import { DAEMON_COMMAND_TYPES } from './daemon-command-types.js';
import { DAEMON_MSG } from './daemon-events.js';
import { TIMELINE_HISTORY_ERROR_REASONS } from './timeline-history-errors.js';
import {
  isSessionResourceOwnerIdentity,
  type SessionResourceOwnerIdentity,
} from './session-resource-lifecycle.js';
import { REMOTE_EXEC_MAX_TIMEOUT_MS, REMOTE_EXEC_MIN_TIMEOUT_MS } from './remote-exec.js';
import {
  KVM_MSG,
  KVM_OCU_TOOL,
  KVM_OCU_TOOLS,
  validateKvmAtxPayload,
  validateKvmMsdPayload,
} from './kvm.js';

export const COMPUTER_USE_ACCESSIBILITY_TREE_TOOL = 'accessibility_tree' as const;
export const COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL = 'wait_for_screen_change' as const;
export const COMPUTER_USE_UNLOCK_SCREEN_TOOL = 'unlock_screen' as const;
export const COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY = 'computer_use_ui_tree_blocklist' as const;
export const COMPUTER_USE_UI_TREE_BLOCKLIST_REVISION_PREF_KEY = 'computer_use_ui_tree_blocklist_revision' as const;
export const COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH = '/api/machine/computer-use/ui-tree-blocklist' as const;
export const CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY = 'computer_use.ui_tree_blocklist.v1' as const;
export const DEFAULT_UI_TREE_BLOCKLIST_APPS: readonly string[] = Object.freeze([]);
export const UI_TREE_BLOCKLIST_MAX_APPS = 64;
export const UI_TREE_BLOCKLIST_MAX_APP_LENGTH = 80;
export const UI_TREE_BLOCKLIST_MCP_TOOLS = Object.freeze({
  GET: 'ui_tree_blocklist_get',
  SET: 'ui_tree_blocklist_set',
} as const);
export type UiTreeBlocklistMcpToolName = (typeof UI_TREE_BLOCKLIST_MCP_TOOLS)[keyof typeof UI_TREE_BLOCKLIST_MCP_TOOLS];
export const UI_TREE_BLOCKLIST_ACTIONS = Object.freeze({
  ADD: 'add',
  REMOVE: 'remove',
  REPLACE: 'replace',
  RESET: 'reset',
} as const);
export const UI_TREE_BLOCKLIST_ACTION_LIST = Object.freeze([
  UI_TREE_BLOCKLIST_ACTIONS.ADD,
  UI_TREE_BLOCKLIST_ACTIONS.REMOVE,
  UI_TREE_BLOCKLIST_ACTIONS.REPLACE,
  UI_TREE_BLOCKLIST_ACTIONS.RESET,
] as const);
export type UiTreeBlocklistAction = (typeof UI_TREE_BLOCKLIST_ACTION_LIST)[number];
export const UI_TREE_APP_BLOCKED_ERROR_PREFIX = 'ui_tree_app_blocked' as const;
export const UI_TREE_BLOCKLIST_WECHAT_ALIASES = Object.freeze([
  'wechat',
  'weixin',
  '微信',
  'com.tencent.xinwechat',
] as const);
const UI_TREE_BLOCKLIST_WECHAT_ALIAS_SET: ReadonlySet<string> = new Set(UI_TREE_BLOCKLIST_WECHAT_ALIASES);
export const MACOS_CGEVENT_MAX_UNICODE_UNITS = 20;

export interface UiTreeBlocklistPrefPayload {
  version: 1;
  apps: string[];
}

/** Normalize an app identifier for case-insensitive, suffix-insensitive blocklist matching. */
export function normalizeUiTreeAppIdentifier(name: string): string {
  return name.trim().toLowerCase().replace(/\.(?:exe|app)$/u, '').trim();
}

/** Sanitize, trim, bound-check, and deduplicate a UI-tree blocklist preserving first-seen display casing. */
export function normalizeUiTreeBlocklistApps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > UI_TREE_BLOCKLIST_MAX_APP_LENGTH) continue;
    const key = normalizeUiTreeAppIdentifier(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= UI_TREE_BLOCKLIST_MAX_APPS) break;
  }
  return out;
}

/**
 * Parse a stored `user_preferences` or API payload into the active UI-tree blocklist.
 * Unset (`null`/`undefined`) and malformed payloads fall back to `[]` (empty by default);
 * explicit arrays (including empty `[]` or `{ version: 1, apps: [...] }`) are preserved.
 */
export function parseStoredUiTreeBlocklistPref(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
    }
  }
  if (parsed === null || parsed === undefined) return [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
  if (Array.isArray(parsed)) return normalizeUiTreeBlocklistApps(parsed);
  if (isRecord(parsed) && Array.isArray(parsed.apps)) {
    return normalizeUiTreeBlocklistApps(parsed.apps);
  }
  return [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
}

export function serializeUiTreeBlocklistPref(apps: readonly string[]): UiTreeBlocklistPrefPayload {
  return {
    version: 1,
    apps: normalizeUiTreeBlocklistApps([...apps]),
  };
}

export interface UiTreeBlocklistMutationInput {
  action: UiTreeBlocklistAction;
  apps?: readonly string[];
}

export type UiTreeBlocklistMutationResult =
  | { ok: true; apps: string[]; added: string[]; removed: string[] }
  | { ok: false; error: string };

function validateUiTreeBlocklistInputApps(
  apps: readonly string[],
  options: { requireNonEmpty: boolean },
): { ok: true; entries: Array<{ display: string; norm: string; isWechat: boolean }> } | { ok: false; error: string } {
  if (!Array.isArray(apps)) {
    return { ok: false, error: 'apps must be an array of app names' };
  }
  if (options.requireNonEmpty && apps.length === 0) {
    return { ok: false, error: 'apps must be a non-empty array' };
  }
  if (apps.length > UI_TREE_BLOCKLIST_MAX_APPS) {
    return { ok: false, error: `UI-tree blocklist supports at most ${UI_TREE_BLOCKLIST_MAX_APPS} apps` };
  }
  const seen = new Set<string>();
  const entries: Array<{ display: string; norm: string; isWechat: boolean }> = [];
  for (const raw of apps) {
    if (typeof raw !== 'string') {
      return { ok: false, error: 'each app name must be a string' };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, error: 'app name must not be empty' };
    }
    if (trimmed.length > UI_TREE_BLOCKLIST_MAX_APP_LENGTH) {
      return { ok: false, error: `app name must be at most ${UI_TREE_BLOCKLIST_MAX_APP_LENGTH} characters` };
    }
    const norm = normalizeUiTreeAppIdentifier(trimmed);
    if (!norm) {
      return { ok: false, error: 'app name must not be empty' };
    }
    if (seen.has(norm)) continue;
    seen.add(norm);
    entries.push({
      display: trimmed,
      norm,
      isWechat: UI_TREE_BLOCKLIST_WECHAT_ALIAS_SET.has(norm),
    });
  }
  if (options.requireNonEmpty && entries.length === 0) {
    return { ok: false, error: 'apps must contain at least one valid app name' };
  }
  if (entries.length > UI_TREE_BLOCKLIST_MAX_APPS) {
    return { ok: false, error: `UI-tree blocklist supports at most ${UI_TREE_BLOCKLIST_MAX_APPS} apps` };
  }
  return { ok: true, entries };
}

/**
 * Pure mutation helper for UI-tree blocklist updates shared across server routes and MCP tools.
 * Supports add, remove (with WeChat alias-group removal equivalence), replace, and reset.
 */
export function applyUiTreeBlocklistMutation(
  currentApps: readonly string[],
  mutation: UiTreeBlocklistMutationInput,
): UiTreeBlocklistMutationResult {
  const current = normalizeUiTreeBlocklistApps([...currentApps]);
  const action = mutation?.action;
  if (!(UI_TREE_BLOCKLIST_ACTION_LIST as readonly string[]).includes(action)) {
    return { ok: false, error: `action must be one of ${UI_TREE_BLOCKLIST_ACTION_LIST.join(', ')}` };
  }
  if (action === UI_TREE_BLOCKLIST_ACTIONS.RESET) {
    if (mutation.apps !== undefined) {
      const validated = validateUiTreeBlocklistInputApps(mutation.apps, { requireNonEmpty: false });
      if (!validated.ok) return validated;
    }
    const next = [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
    const currentKeys = new Set(current.map((item) => normalizeUiTreeAppIdentifier(item)));
    const nextKeys = new Set(next.map((item) => normalizeUiTreeAppIdentifier(item)));
    const added = next.filter((item) => !currentKeys.has(normalizeUiTreeAppIdentifier(item)));
    const removed = current.filter((item) => !nextKeys.has(normalizeUiTreeAppIdentifier(item)));
    return { ok: true, apps: next, added, removed };
  }
  if (action === UI_TREE_BLOCKLIST_ACTIONS.ADD) {
    const validated = validateUiTreeBlocklistInputApps(mutation.apps as readonly string[], { requireNonEmpty: true });
    if (!validated.ok) return validated;
    const next = [...current];
    const existingKeys = new Set(current.map((item) => normalizeUiTreeAppIdentifier(item)));
    const added: string[] = [];
    for (const entry of validated.entries) {
      if (existingKeys.has(entry.norm)) continue;
      existingKeys.add(entry.norm);
      next.push(entry.display);
      added.push(entry.display);
    }
    if (next.length > UI_TREE_BLOCKLIST_MAX_APPS) {
      return { ok: false, error: `UI-tree blocklist supports at most ${UI_TREE_BLOCKLIST_MAX_APPS} apps` };
    }
    return { ok: true, apps: next, added, removed: [] };
  }
  if (action === UI_TREE_BLOCKLIST_ACTIONS.REMOVE) {
    const validated = validateUiTreeBlocklistInputApps(mutation.apps as readonly string[], { requireNonEmpty: true });
    if (!validated.ok) return validated;
    const removeNorms = new Set(validated.entries.map((entry) => entry.norm));
    const removeWechat = validated.entries.some((entry) => entry.isWechat);
    const next: string[] = [];
    const removed: string[] = [];
    for (const item of current) {
      const norm = normalizeUiTreeAppIdentifier(item);
      if (removeNorms.has(norm) || (removeWechat && UI_TREE_BLOCKLIST_WECHAT_ALIAS_SET.has(norm))) {
        removed.push(item);
      } else {
        next.push(item);
      }
    }
    return { ok: true, apps: next, added: [], removed };
  }
  if (mutation.apps === undefined) {
    return { ok: false, error: 'apps is required for replace' };
  }
  const validated = validateUiTreeBlocklistInputApps(mutation.apps, { requireNonEmpty: false });
  if (!validated.ok) return validated;
  const next = validated.entries.map((entry) => entry.display);
  const currentKeys = new Set(current.map((item) => normalizeUiTreeAppIdentifier(item)));
  const nextKeys = new Set(validated.entries.map((entry) => entry.norm));
  const added = next.filter((item) => !currentKeys.has(normalizeUiTreeAppIdentifier(item)));
  const removed = current.filter((item) => !nextKeys.has(normalizeUiTreeAppIdentifier(item)));
  return { ok: true, apps: next, added, removed };
}

/**
 * Return the matching blocklist display name when any candidate matches the blocklist.
 * Any WeChat alias in the blocklist matches all built-in WeChat aliases (3.x, 4.x, zh name, macOS bundle ID).
 */
export function matchBlockedUiTreeApp(
  candidates: string | readonly (string | null | undefined)[],
  blocklist: readonly string[],
): string | null {
  if (blocklist.length === 0) return null;
  const list = typeof candidates === 'string' ? [candidates] : candidates;
  const entries: Array<{ display: string; norm: string; isWechat: boolean }> = [];
  let wechatEntry: string | null = null;
  for (const entry of blocklist) {
    if (typeof entry !== 'string') continue;
    const display = entry.trim();
    const norm = normalizeUiTreeAppIdentifier(display);
    if (!norm) continue;
    const isWechat = UI_TREE_BLOCKLIST_WECHAT_ALIAS_SET.has(norm);
    entries.push({ display, norm, isWechat });
    if (isWechat && wechatEntry === null) wechatEntry = display;
  }
  if (entries.length === 0) return null;
  for (const candidate of list) {
    if (typeof candidate !== 'string') continue;
    const norm = normalizeUiTreeAppIdentifier(candidate);
    if (!norm) continue;
    const exact = entries.find((entry) => entry.norm === norm);
    if (exact) return exact.display;
    if (wechatEntry !== null && UI_TREE_BLOCKLIST_WECHAT_ALIAS_SET.has(norm)) {
      return wechatEntry;
    }
  }
  return null;
}

export function formatUiTreeAppBlockedError(app: string): string {
  const safeApp = app.trim() || 'unknown';
  return `${UI_TREE_APP_BLOCKED_ERROR_PREFIX}:${safeApp}`;
}

export function formatUiTreeAppBlockedMessage(app: string): string {
  const safeApp = app.trim() || 'unknown';
  return `${formatUiTreeAppBlockedError(safeApp)}: UI tree / accessibility scan is blocked for "${safeApp}". Do not retry accessibility_tree or get_app_state for this app; use screenshot or AIKVMbox instead. You can inspect or adjust the list via ${UI_TREE_BLOCKLIST_MCP_TOOLS.GET} / ${UI_TREE_BLOCKLIST_MCP_TOOLS.SET} (only modify when the user explicitly asks).`;
}

export function isUiTreeAppBlockedError(error: string | null | undefined): boolean {
  if (typeof error !== 'string') return false;
  const lower = error.trim().toLowerCase();
  return lower === UI_TREE_APP_BLOCKED_ERROR_PREFIX
    || lower.startsWith(`${UI_TREE_APP_BLOCKED_ERROR_PREFIX}:`);
}

/**
 * True only for an `action_batch` payload that is structurally valid except for
 * one or more explicit `accessibility_tree` / `get_app_state` steps so callers
 * can let authorized owner blocklist preflight return `ui_tree_app_blocked:<app>`
 * before strict step-allowlist validation rejects the request.
 */
export function isUiTreeBatchPreflightCandidate(
  tool: unknown,
  args: unknown,
): boolean {
  if (tool !== 'action_batch' || !isRecord(args) || !Array.isArray(args.steps)) return false;
  if (args.steps.length === 0 || args.steps.length > COMPUTER_USE_ACTION_BATCH_MAX_STEPS) return false;
  let hasUiTreeStep = false;
  const sanitizedSteps: unknown[] = [];
  for (const step of args.steps) {
    if (!isRecord(step)) return false;
    if (step.tool === COMPUTER_USE_ACCESSIBILITY_TREE_TOOL || step.tool === 'get_app_state') {
      if (step.arguments !== undefined && !isRecord(step.arguments)) return false;
      hasUiTreeStep = true;
      sanitizedSteps.push({
        ...(step.delayBeforeMs !== undefined ? { delayBeforeMs: step.delayBeforeMs } : {}),
        ...(step.retries !== undefined ? { retries: step.retries } : {}),
        tool: 'sleep',
        arguments: { ms: COMPUTER_USE_BATCH_SLEEP_MIN_MS },
      });
    } else {
      sanitizedSteps.push(step);
    }
  }
  if (!hasUiTreeStep) return false;
  return validateComputerUseArguments('action_batch', { ...args, steps: sanitizedSteps }).ok;
}

export type KeyboardTextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'tab' }
  | { kind: 'return' };

/** Split input text into plain-text runs and Tab / Return control-key segments. */
export function tokenizeKeyboardTextSegments(text: string): KeyboardTextSegment[] {
  if (!text) return [];
  const out: KeyboardTextSegment[] = [];
  let bufStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\t' || ch === '\n' || ch === '\r') {
      if (i > bufStart) {
        out.push({ kind: 'text', text: text.slice(bufStart, i) });
      }
      if (ch === '\t') {
        out.push({ kind: 'tab' });
      } else {
        out.push({ kind: 'return' });
        if (ch === '\r' && text[i + 1] === '\n') {
          i += 1;
        }
      }
      bufStart = i + 1;
    }
  }
  if (bufStart < text.length) {
    out.push({ kind: 'text', text: text.slice(bufStart) });
  }
  return out;
}

/** Chunk text into UTF-16 code-unit arrays bounded by maxUnits without splitting surrogate pairs. */
export function chunkUtf16UnitsForMacos(
  text: string,
  maxUnits: number = MACOS_CGEVENT_MAX_UNICODE_UNITS,
): number[][] {
  if (!text) return [];
  const limit = Math.max(2, Math.floor(maxUnits));
  const chunks: number[][] = [];
  let current: number[] = [];
  for (const ch of text) {
    const needed = ch.length;
    if (current.length > 0 && current.length + needed > limit) {
      chunks.push(current);
      current = [];
    }
    for (let i = 0; i < ch.length; i += 1) {
      current.push(ch.charCodeAt(i));
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export function hasNonAsciiChars(text: string): boolean {
  return /[^\x00-\x7F]/u.test(text);
}

export const DIRECT_INPUT_PARTIAL_DELIVERY_ERROR = 'direct_input_partial_delivery';

export type CoordinateClickButton = 'left' | 'right' | 'middle';

export interface CoordinateClickParams {
  app: string;
  x: number;
  y: number;
  button: CoordinateClickButton;
  clicks: 1 | 2 | 3;
  smooth: boolean;
}

/** Parse pure coordinate click parameters eligible for fast OS handling (preserving `smooth` for platform routing). */
export function parseFastCoordinateClickArgs(
  tool: string,
  args: Record<string, unknown> | null | undefined,
): CoordinateClickParams | null {
  if (tool !== 'click' || !isRecord(args)) return null;
  if (args.smooth !== undefined && typeof args.smooth !== 'boolean') return null;
  if (args.element_index !== undefined && args.element_index !== null) return null;
  if (typeof args.app !== 'string' || !args.app.trim()) return null;
  if (typeof args.x !== 'number' || !Number.isFinite(args.x)) return null;
  if (typeof args.y !== 'number' || !Number.isFinite(args.y)) return null;
  const rawButton = args.mouse_button !== undefined ? args.mouse_button : args.button;
  let button: CoordinateClickButton = 'left';
  if (rawButton !== undefined) {
    if (rawButton !== 'left' && rawButton !== 'right' && rawButton !== 'middle') return null;
    button = rawButton;
  }
  const rawClicks = args.click_count !== undefined ? args.click_count : args.clicks;
  let clicks: 1 | 2 | 3 = 1;
  if (rawClicks !== undefined) {
    if (typeof rawClicks !== 'number' || !Number.isFinite(rawClicks)) return null;
    clicks = Math.min(Math.max(Math.round(rawClicks), 1), 3) as 1 | 2 | 3;
  }
  return {
    app: args.app.trim(),
    x: args.x,
    y: args.y,
    button,
    clicks,
    smooth: args.smooth === true,
  };
}

export const COMPUTER_USE_TOOLS = [
  'list_apps',
  'get_app_state',
  COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
  KVM_OCU_TOOL.SCREENSHOT,
  COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL,
  KVM_OCU_TOOL.CLICK,
  KVM_OCU_TOOL.MOVE,
  KVM_OCU_TOOL.MOUSE_DOWN,
  KVM_OCU_TOOL.MOUSE_UP,
  KVM_OCU_TOOL.RIGHT_CLICK,
  KVM_OCU_TOOL.DOUBLE_CLICK,
  KVM_OCU_TOOL.TRIPLE_CLICK,
  KVM_OCU_TOOL.MIDDLE_CLICK,
  'perform_secondary_action',
  KVM_OCU_TOOL.SCROLL,
  KVM_OCU_TOOL.DRAG,
  KVM_OCU_TOOL.TYPE,
  KVM_OCU_TOOL.TYPE_TEXT,
  KVM_OCU_TOOL.KEY,
  KVM_OCU_TOOL.PRESS_KEY,
  KVM_OCU_TOOL.HOLD_KEY,
  'set_value',
  'action_batch',
  'shell_session1',
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_fill',
  'browser_press',
  'browser_evaluate',
  'browser_batch',
  'browser_close',
  COMPUTER_USE_UNLOCK_SCREEN_TOOL,
  KVM_OCU_TOOL.KVM_MSD,
  KVM_OCU_TOOL.KVM_ATX,
] as const;

export type ComputerUseToolName = (typeof COMPUTER_USE_TOOLS)[number];

/**
 * Tools that only look. Re-running one of these changes nothing on the remote
 * machine, so a request whose answer was lost can simply be asked again.
 *
 * Everything not listed here acts: a click, a keystroke, a shell command, a
 * navigation. When the answer to one of those goes missing there is no way to
 * tell from here whether it ran, and asking again risks doing it twice --
 * which is worse than reporting that the answer went missing. The list is
 * therefore an allowlist, so a tool added later is treated as acting until
 * someone says otherwise.
 */
export const COMPUTER_USE_READ_ONLY_TOOLS = [
  'list_apps',
  'get_app_state',
  COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
  KVM_OCU_TOOL.SCREENSHOT,
  COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL,
  'browser_snapshot',
] as const satisfies readonly ComputerUseToolName[];

export function isReadOnlyComputerUseTool(tool: ComputerUseToolName): boolean {
  return (COMPUTER_USE_READ_ONLY_TOOLS as readonly string[]).includes(tool);
}

export const COMPUTER_USE_DOC_TOPICS = [
  'overview',
  'workflow',
  'tools',
  'browser',
  'windows',
  'kvm',
  'safety',
] as const;

export type ComputerUseDocTopic = (typeof COMPUTER_USE_DOC_TOPICS)[number];

export const COMPUTER_USE_DEFAULT_TIMEOUT_MS = 30_000;
export const COMPUTER_USE_MIN_TIMEOUT_MS = 1_000;
/** Maximum for GUI and browser Computer Use methods. */
export const COMPUTER_USE_MAX_TIMEOUT_MS = 120_000;
/** Default for the active-user shell when timeoutMs is omitted: 30 minutes. */
export const COMPUTER_USE_SHELL_SESSION1_DEFAULT_TIMEOUT_MS = 1_800_000;
/** Maximum for the active-user shell; intentionally longer than GUI actions: 1 hour. */
export const COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS = 3_600_000;
/** Maximum concurrent shell_session1 executions per controlled node. */
export const COMPUTER_USE_SHELL_CONCURRENCY_LIMIT = 8;
export const COMPUTER_USE_MAX_ARGUMENT_BYTES = 256 * 1024;
export const COMPUTER_USE_MAX_TEXT_BYTES = 256 * 1024;
export const COMPUTER_USE_MAX_IMAGE_BASE64_BYTES = 2 * 1024 * 1024;
export const COMPUTER_USE_MAX_ERROR_BYTES = 8 * 1024;
/** Optional cursor travel duration for coordinate drag actions. */
export const COMPUTER_USE_DRAG_DURATION_MIN_MS = 100;
export const COMPUTER_USE_DRAG_DURATION_MAX_MS = 20_000;
/** Bounded fast-control batch limits and defaults (OCU 2.0). */
export const COMPUTER_USE_ACTION_BATCH_MAX_STEPS = 200;
export const COMPUTER_USE_BROWSER_BATCH_MAX_STEPS = 16;
export const COMPUTER_USE_BATCH_SLEEP_MIN_MS = 10;
export const COMPUTER_USE_BATCH_SLEEP_MAX_MS = 2_000;
export const COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS = 0;
export const COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS = 10_000;
export const COMPUTER_USE_BATCH_STEP_RETRIES_MIN = 0;
export const COMPUTER_USE_BATCH_STEP_RETRIES_MAX = 3;
export const COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES = 1;
export const COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS = 0;
export const COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS = 5_000;
export const COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS = 500;
export const COMPUTER_USE_BATCH_RETRY_MIN_STEP_MARGIN_MS = 100;
export const COMPUTER_USE_BROWSER_WAIT_MIN_MS = 100;
export const COMPUTER_USE_BROWSER_WAIT_MAX_MS = 10_000;
export const COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS = 5_000;
/** Bounded limits and defaults for `wait_for_screen_change` polling & pixel diffing. */
export const COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MIN_MS = 500;
export const COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MAX_MS = 30_000;
export const COMPUTER_USE_WAIT_SCREEN_TIMEOUT_DEFAULT_MS = 10_000;
export const COMPUTER_USE_WAIT_SCREEN_POLL_MIN_MS = 250;
export const COMPUTER_USE_WAIT_SCREEN_POLL_MAX_MS = 2_000;
export const COMPUTER_USE_WAIT_SCREEN_POLL_DEFAULT_MS = 500;
export const COMPUTER_USE_WAIT_SCREEN_THRESHOLD_MIN = 0;
export const COMPUTER_USE_WAIT_SCREEN_THRESHOLD_MAX = 1;
export const COMPUTER_USE_WAIT_SCREEN_THRESHOLD_DEFAULT = 0.02;
export const COMPUTER_USE_WAIT_SCREEN_CHANNEL_DELTA_THRESHOLD = 12;
export const COMPUTER_USE_WAIT_SCREEN_MAX_GRID_SAMPLES = 64;

export interface ComputerUseScreenRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

const SCREEN_REGION_KEYS = new Set(['x', 'y', 'width', 'height']);

export function parseComputerUseScreenRegion(raw: unknown): ComputerUseScreenRegion | null {
  if (!isRecord(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (!SCREEN_REGION_KEYS.has(key)) return null;
  }
  const { x, y, width, height } = raw;
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < 0) return null;
  if (typeof y !== 'number' || !Number.isSafeInteger(y) || y < 0) return null;
  if (typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0) return null;
  if (typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0) return null;
  return { x, y, width, height };
}
export const COMPUTER_USE_ACTION_BATCH_ALLOWED_STEP_TOOLS = [
  'click',
  'move',
  'mouse_down',
  'mouse_up',
  'right_click',
  'double_click',
  'triple_click',
  'middle_click',
  'perform_secondary_action',
  'scroll',
  'drag',
  'type',
  'type_text',
  'key',
  'press_key',
  'hold_key',
  'set_value',
  'sleep',
] as const;
export const COMPUTER_USE_BROWSER_BATCH_ALLOWED_STEP_TOOLS = [
  'browser_navigate',
  'browser_wait_for',
  'browser_click',
  'browser_fill',
  'browser_press',
  'browser_evaluate',
  'sleep',
] as const;
export const COMPUTER_USE_POST_STATE_MODES = ['none', 'app_state', 'snapshot'] as const;
export type ComputerUsePostStateMode = (typeof COMPUTER_USE_POST_STATE_MODES)[number];
export type ComputerUseStepDelaySpec = number | readonly [number, number];
export interface ParsedComputerUseStepDelayRange {
  minMs: number;
  maxMs: number;
}

export function parseComputerUseStepDelaySpec(
  raw: unknown,
  minMs: number = COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS,
  maxMs: number = COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS,
): ParsedComputerUseStepDelayRange | null {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < minMs || raw > maxMs) {
      return null;
    }
    return { minMs: raw, maxMs: raw };
  }
  if (Array.isArray(raw) && raw.length === 2) {
    const [minRaw, maxRaw] = raw;
    if (typeof minRaw !== 'number'
      || typeof maxRaw !== 'number'
      || !Number.isInteger(minRaw)
      || !Number.isInteger(maxRaw)
      || minRaw < minMs
      || maxRaw > maxMs
      || minRaw > maxRaw) {
      return null;
    }
    return { minMs: minRaw, maxMs: maxRaw };
  }
  return null;
}

export function parseComputerUseRetryDelaySpec(raw: unknown): ParsedComputerUseStepDelayRange | null {
  return parseComputerUseStepDelaySpec(
    raw,
    COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS,
    COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS,
  );
}

export function resolveComputerUseBatchRetryDelayRange(raw: unknown): ParsedComputerUseStepDelayRange {
  if (raw !== undefined) {
    const parsed = parseComputerUseRetryDelaySpec(raw);
    if (parsed) return parsed;
  }
  return {
    minMs: COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS,
    maxMs: COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS,
  };
}

export function parseComputerUseBatchRetries(raw: unknown): number | null {
  if (typeof raw !== 'number'
    || !Number.isInteger(raw)
    || raw < COMPUTER_USE_BATCH_STEP_RETRIES_MIN
    || raw > COMPUTER_USE_BATCH_STEP_RETRIES_MAX) {
    return null;
  }
  return raw;
}

export function resolveComputerUseBatchExplicitRetries(opts: {
  stepRetries?: unknown;
  topLevelStepRetries?: unknown;
}): number | null {
  if (opts.stepRetries !== undefined) {
    return parseComputerUseBatchRetries(opts.stepRetries);
  }
  if (opts.topLevelStepRetries !== undefined) {
    return parseComputerUseBatchRetries(opts.topLevelStepRetries);
  }
  return null;
}

export function extractLeadingBatchErrorCode(rawError: string): string {
  const trimmed = rawError.trim();
  if (!trimmed) return '';
  const withoutJsErr = trimmed.replace(/^(?:[A-Za-z]*Error:\s*)+/u, '');
  const match = withoutJsErr.match(/^([A-Za-z0-9_]+)(?::|\s|$)/u);
  if (match) return match[1]!.toLowerCase();
  return '';
}

export function isCdpTimeoutBatchError(rawError: string): boolean {
  const code = extractLeadingBatchErrorCode(rawError);
  return code === 'browser_cdp_timeout';
}

export function isHardNonRetryableBatchError(rawError: string, errorCode?: string): boolean {
  const trimmed = rawError.trim();
  const code = (errorCode ?? extractLeadingBatchErrorCode(trimmed)).toLowerCase();
  if (!code) {
    return trimmed.toLowerCase() === 'broken pipe';
  }
  if (code === DIRECT_INPUT_PARTIAL_DELIVERY_ERROR
    || code === 'aborted'
    || code === 'cancelled'
    || code === 'authority_revoked'
    || code === UI_TREE_APP_BLOCKED_ERROR_PREFIX
    || code === TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED
    || code === 'browser_timeout'
    || code === 'aborterror'
    || code === 'auth_failed'
    || code === 'kvm_auth_failed'
    || code === 'kvm_unavailable'
    || code === 'browser_cdp_not_connected'
    || code === 'browser_closed'
    || code === 'target_closed'
    || code === 'session_closed'
    || code === 'pipe_closed'
    || code === 'transport_closed'
    || code === 'broken_pipe'
    || code === 'invalid_selector'
    || code === 'url_required'
    || code === 'value_required'
    || code === 'key_required'
    || code === 'script_required'
    || code === 'unsupported_step_tool'
    || code === 'drag_duration_unsupported_platform'
    || code === 'stoponwindowchange'
    || code === 'window_changed'
    || code === 'eof') {
    return true;
  }
  if (code.startsWith('invalid_')
    || code.startsWith('unexpected_')
    || code.startsWith('foreground_')) {
    return true;
  }
  return false;
}

export function isSafeDefaultRetryableBatchError(
  stepTool: string,
  rawError: string,
  errorCode?: string,
): boolean {
  if (stepTool === 'sleep' || stepTool === 'browser_evaluate' || stepTool === 'browser_navigate') {
    return false;
  }
  const code = (errorCode ?? extractLeadingBatchErrorCode(rawError)).toLowerCase();
  if (isHardNonRetryableBatchError(rawError, code)) return false;
  if (stepTool === 'browser_wait_for' && code === 'wait_timeout') {
    return true;
  }
  return code === 'element_not_found' || code === 'no_app_state';
}

export function resolveComputerUseBatchStepMaxRetries(opts: {
  stepTool: string;
  explicitRetries: number | null;
  error: string;
  errorCode?: string;
}): number {
  if (opts.stepTool === 'sleep') return 0;
  if (isHardNonRetryableBatchError(opts.error, opts.errorCode)) return 0;
  if (opts.explicitRetries !== null) return opts.explicitRetries;
  return isSafeDefaultRetryableBatchError(opts.stepTool, opts.error, opts.errorCode)
    ? COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES
    : 0;
}

export function computerUseBatchMinRetryStepMarginMs(
  stepTool: string,
  stepArgs?: Record<string, unknown>,
): number {
  if (stepTool === 'drag' && stepArgs && typeof stepArgs.duration_ms === 'number' && Number.isFinite(stepArgs.duration_ms) && stepArgs.duration_ms > 0) {
    return Math.max(COMPUTER_USE_BATCH_RETRY_MIN_STEP_MARGIN_MS, Math.round(stepArgs.duration_ms) + 2_000);
  }
  return COMPUTER_USE_BATCH_RETRY_MIN_STEP_MARGIN_MS;
}

export function resolveComputerUseBatchStepDelayRange(opts: {
  stepIndex: number;
  stepTool: string;
  prevStepTool?: string;
  stepDelayBeforeMs?: unknown;
  topLevelStepDelayMs?: unknown;
}): ParsedComputerUseStepDelayRange | null {
  if (opts.stepDelayBeforeMs !== undefined) {
    return parseComputerUseStepDelaySpec(opts.stepDelayBeforeMs);
  }
  if (opts.stepIndex <= 0) return null;
  if (opts.stepTool === 'sleep' || opts.prevStepTool === 'sleep') return null;
  if (opts.topLevelStepDelayMs === undefined) return null;
  return parseComputerUseStepDelaySpec(opts.topLevelStepDelayMs);
}

export function sampleComputerUseStepDelayMs(
  range: ParsedComputerUseStepDelayRange | null,
  randomFn: () => number = Math.random,
): number {
  if (!range || (range.minMs === 0 && range.maxMs === 0)) return 0;
  if (range.minMs === range.maxMs) return range.minMs;
  const span = range.maxMs - range.minMs + 1;
  const sampled = Math.floor(randomFn() * span) + range.minMs;
  return Math.min(Math.max(sampled, range.minMs), range.maxMs);
}
export const COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS = 16 as const;
export const COMPUTER_USE_MULTI_MACHINE_DEFAULT_CONCURRENCY = 4 as const;
export const COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY = 8 as const;
export const COMPUTER_USE_RECIPE_VERSION = 1 as const;
export const COMPUTER_USE_RECIPE_EARLY_STOP_POLICIES = ['report', 'ai_heal'] as const;
export type ComputerUseRecipeEarlyStopPolicy = (typeof COMPUTER_USE_RECIPE_EARLY_STOP_POLICIES)[number];
export const COMPUTER_USE_OBSERVATION_MODES = ['elements', 'image', 'both'] as const;
export type ComputerUseObservationMode = (typeof COMPUTER_USE_OBSERVATION_MODES)[number];
export const COMPUTER_USE_RECIPE_TOOLS = ['action_batch', 'browser_batch'] as const;
export type ComputerUseRecipeToolName = (typeof COMPUTER_USE_RECIPE_TOOLS)[number];
export const COMPUTER_USE_RECIPE_TARGET_OSES = ['macos', 'windows', 'linux', 'any'] as const;
export type ComputerUseRecipeTargetOs = (typeof COMPUTER_USE_RECIPE_TARGET_OSES)[number];
export const COMPUTER_USE_STATE_DEFAULT_MAX_NODES = 200 as const;
export const COMPUTER_USE_STATE_MAX_NODES = 1_500 as const;
export const COMPUTER_USE_STATE_DEFAULT_MAX_DEPTH = 20 as const;
export const COMPUTER_USE_STATE_MAX_DEPTH = 80 as const;
export const COMPUTER_USE_BROWSER_SNAPSHOT_DEFAULT_MAX_NODES = 80 as const;
export const COMPUTER_USE_IMAGE_FORMATS = ['jpeg', 'png', 'webp'] as const;
export const COMPUTER_USE_IMAGE_QUALITY_MIN = 1 as const;
export const COMPUTER_USE_IMAGE_QUALITY_MAX = 100 as const;
export const COMPUTER_USE_IMAGE_MAX_WIDTH_MIN = 320 as const;
export const COMPUTER_USE_IMAGE_MAX_WIDTH_MAX = 3_840 as const;

export interface ComputerUseRecipeV1 {
  version: typeof COMPUTER_USE_RECIPE_VERSION;
  name: string;
  tool: ComputerUseRecipeToolName;
  arguments: Record<string, unknown>;
  targetOs?: ComputerUseRecipeTargetOs;
  observationMode?: ComputerUseObservationMode;
  onEarlyStop: ComputerUseRecipeEarlyStopPolicy;
  description?: string;
}
/** Recommended reasoning effort and low-tier subscription models for OCU GUI loops (zero extra API cost). */
export const COMPUTER_USE_DEFAULT_MODEL_EFFORT = 'low' as const;
export const COMPUTER_USE_RECOMMENDED_SUBSCRIPTION_LOW_MODELS = {
  'agy-sdk': 'gemini-4-hydrogen-low',
  'claude-code-sdk': 'haiku',
  'codex-sdk': 'terra',
} as const;
export const COMPUTER_USE_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const COMPUTER_USE_HTTP_PROTOCOL = 'imcodes.computer_use.http.v1' as const;
export const COMPUTER_USE_HTTP_ENVELOPE_VERSION = 1 as const;
export const COMPUTER_USE_HTTP_RESPONSE_MAX_BYTES =
  (COMPUTER_USE_MAX_TEXT_BYTES + COMPUTER_USE_MAX_IMAGE_BASE64_BYTES + COMPUTER_USE_MAX_ERROR_BYTES) * 6 + 4096;

export const COMPUTER_USE_OUTCOMES = [
  'not_dispatched',
  'dispatched_no_result',
  'completed',
  'tool_error',
] as const;

export type ComputerUseOutcome = (typeof COMPUTER_USE_OUTCOMES)[number];

export const COMPUTER_USE_HTTP_REASON = {
  INVALID_REQUEST: 'invalid_request',
  SCOPED_AUTH: 'scoped_auth',
  TARGET_FORBIDDEN: 'target_forbidden',
  EXEC_DISABLED: 'exec_disabled',
  TARGET_UNAVAILABLE: 'target_unavailable',
  RELAY_DEADLINE: 'relay_deadline',
  INVALID_RESULT: 'invalid_result',
} as const;

export type ComputerUseHttpReason = (typeof COMPUTER_USE_HTTP_REASON)[keyof typeof COMPUTER_USE_HTTP_REASON];

export interface ComputerUseRequest {
  correlationId: string;
  tool: ComputerUseToolName;
  arguments?: Record<string, unknown>;
  timeoutMs?: number;
  resourceOwner?: SessionResourceOwnerIdentity;
  uiTreeBlocklist?: string[];
}

export interface ComputerUseContentItem {
  type: 'text' | 'image';
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ComputerUseResult {
  correlationId: string;
  ok: boolean;
  tool: ComputerUseToolName;
  content: ComputerUseContentItem[];
  durationMs: number;
  error?: string;
  timedOut?: boolean;
  truncated?: boolean;
}

export interface ComputerUseFrame extends ComputerUseRequest {
  type: typeof DAEMON_COMMAND_TYPES.COMPUTER_USE;
}

export interface ComputerUseResultFrame extends ComputerUseResult {
  type: typeof DAEMON_MSG.COMPUTER_USE_RESULT;
}

export interface ComputerUseHttpEnvelope {
  protocol: typeof COMPUTER_USE_HTTP_PROTOCOL;
  version: typeof COMPUTER_USE_HTTP_ENVELOPE_VERSION;
  outcome: ComputerUseOutcome;
  result?: ComputerUseResult;
  reason?: ComputerUseHttpReason;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

export interface ComputerUseUnlockResultPayload {
  ok: boolean;
  unlocked: boolean;
  alreadyUnlocked: boolean;
}

export function parseUnlockScreenResult(
  result: ComputerUseResult | undefined,
): ComputerUseUnlockResultPayload | null {
  if (!result || !result.ok || result.tool !== COMPUTER_USE_UNLOCK_SCREEN_TOOL) return null;
  for (const item of result.content) {
    if (item.type !== 'text' || typeof item.text !== 'string') continue;
    try {
      const parsed = JSON.parse(item.text) as Record<string, unknown>;
      if (typeof parsed.unlocked === 'boolean' && typeof parsed.alreadyUnlocked === 'boolean') {
        return {
          ok: true,
          unlocked: parsed.unlocked,
          alreadyUnlocked: parsed.alreadyUnlocked,
        };
      }
    } catch {
      // Ignore malformed/non-JSON content items and keep scanning.
    }
  }
  return null;
}

export function computerUseDefaultTimeoutMs(tool: ComputerUseToolName): number {
  return tool === 'shell_session1'
    ? COMPUTER_USE_SHELL_SESSION1_DEFAULT_TIMEOUT_MS
    : COMPUTER_USE_DEFAULT_TIMEOUT_MS;
}

export function computerUseMaxTimeoutMs(tool: ComputerUseToolName): number {
  return tool === 'shell_session1'
    ? COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS
    : COMPUTER_USE_MAX_TIMEOUT_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isComputerUseTool(value: unknown): value is ComputerUseToolName {
  return typeof value === 'string' && (COMPUTER_USE_TOOLS as readonly string[]).includes(value);
}

function isContentItem(value: unknown): value is ComputerUseContentItem {
  if (!isRecord(value)) return false;
  if (value.type !== 'text' && value.type !== 'image') return false;
  if (value.text !== undefined && typeof value.text !== 'string') return false;
  if (value.data !== undefined && typeof value.data !== 'string') return false;
  if (value.mimeType !== undefined && typeof value.mimeType !== 'string') return false;
  if (value.type === 'text') {
    if (typeof value.text !== 'string') return false;
    return utf8ByteLength(value.text) <= COMPUTER_USE_MAX_TEXT_BYTES;
  }
  if (typeof value.data !== 'string'
    || typeof value.mimeType !== 'string'
    || !(COMPUTER_USE_IMAGE_MIME_TYPES as readonly string[]).includes(value.mimeType)) return false;
  return utf8ByteLength(value.data) <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES;
}

const COMPUTER_USE_REQUEST_KEYS = new Set(['type', 'correlationId', 'tool', 'arguments', 'timeoutMs', 'resourceOwner', 'uiTreeBlocklist']);
const COMPUTER_USE_RESULT_KEYS = new Set(['type', 'correlationId', 'ok', 'tool', 'content', 'durationMs', 'error', 'timedOut', 'truncated']);
const COMPUTER_USE_HTTP_ENVELOPE_KEYS = new Set(['protocol', 'version', 'outcome', 'result', 'reason']);
const COMPUTER_USE_HTTP_REASONS: ReadonlySet<string> = new Set(Object.values(COMPUTER_USE_HTTP_REASON));

const DESKTOP_ACTION_TOOLS = new Set<string>([
  ...KVM_OCU_TOOLS.filter((t) => t !== KVM_OCU_TOOL.KVM_MSD && t !== KVM_OCU_TOOL.KVM_ATX && t !== KVM_OCU_TOOL.SCREENSHOT),
  'perform_secondary_action',
  'set_value',
  'action_batch',
]);

const BROWSER_POST_SNAPSHOT_TOOLS = new Set<string>([
  'browser_open',
  'browser_navigate',
  'browser_click',
  'browser_fill',
  'browser_press',
  'browser_evaluate',
  'browser_batch',
]);

export function isBrowserComputerUseTool(tool: string): boolean {
  return tool.startsWith('browser_');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateSleepStep(step: Record<string, unknown>, stepArgs: Record<string, unknown>, index: number): string | null {
  const argsMs = stepArgs.ms;
  const topMs = step.ms;
  if (argsMs !== undefined && topMs !== undefined && argsMs !== topMs) {
    return `invalid_sleep_ms:${index}`;
  }
  const ms = argsMs !== undefined ? argsMs : topMs;
  if (typeof ms !== 'number'
    || !Number.isInteger(ms)
    || ms < COMPUTER_USE_BATCH_SLEEP_MIN_MS
    || ms > COMPUTER_USE_BATCH_SLEEP_MAX_MS) {
    return `invalid_sleep_ms:${index}`;
  }
  return null;
}

export function validateComputerUseArguments(
  tool: ComputerUseToolName,
  args: Record<string, unknown> | undefined,
): ValidationResult<Record<string, unknown> | undefined> {
  if (args === undefined) {
    if (tool === 'action_batch' || tool === 'browser_batch') {
      return { ok: false, error: 'invalid_steps' };
    }
    return { ok: true, value: undefined };
  }

  if (args.returnStateAfter !== undefined) {
    if (!DESKTOP_ACTION_TOOLS.has(tool)
      || typeof args.returnStateAfter !== 'string'
      || !(COMPUTER_USE_POST_STATE_MODES as readonly string[]).includes(args.returnStateAfter)) {
      return { ok: false, error: 'invalid_returnStateAfter' };
    }
  }
  if (args.returnSnapshotAfter !== undefined) {
    if (!BROWSER_POST_SNAPSHOT_TOOLS.has(tool) || typeof args.returnSnapshotAfter !== 'boolean') {
      return { ok: false, error: 'invalid_returnSnapshotAfter' };
    }
  }
  if (args.includeImage !== undefined && typeof args.includeImage !== 'boolean') {
    return { ok: false, error: 'invalid_includeImage' };
  }
  if (args.includeState !== undefined && typeof args.includeState !== 'boolean') {
    return { ok: false, error: 'invalid_includeState' };
  }
  if (args.imageFormat !== undefined) {
    if (typeof args.imageFormat !== 'string' || !(COMPUTER_USE_IMAGE_FORMATS as readonly string[]).includes(args.imageFormat)) {
      return { ok: false, error: 'invalid_imageFormat' };
    }
  }
  if (args.imageQuality !== undefined) {
    const q = args.imageQuality;
    if (typeof q !== 'number' || !Number.isFinite(q) || q < COMPUTER_USE_IMAGE_QUALITY_MIN || q > COMPUTER_USE_IMAGE_QUALITY_MAX) {
      return { ok: false, error: 'invalid_imageQuality' };
    }
  }
  if (args.imageMaxWidth !== undefined) {
    const w = args.imageMaxWidth;
    if (typeof w !== 'number' || !Number.isFinite(w) || w < COMPUTER_USE_IMAGE_MAX_WIDTH_MIN || w > COMPUTER_USE_IMAGE_MAX_WIDTH_MAX) {
      return { ok: false, error: 'invalid_imageMaxWidth' };
    }
  }
  if (args.maxNodes !== undefined) {
    const mn = args.maxNodes;
    if (typeof mn !== 'number' || !Number.isInteger(mn) || mn < 1 || mn > COMPUTER_USE_STATE_MAX_NODES) {
      return { ok: false, error: 'invalid_maxNodes' };
    }
  }
  if (args.maxDepth !== undefined) {
    const md = args.maxDepth;
    if (typeof md !== 'number' || !Number.isInteger(md) || md < 1 || md > COMPUTER_USE_STATE_MAX_DEPTH) {
      return { ok: false, error: 'invalid_maxDepth' };
    }
  }
  if (args.snapshotId !== undefined && !isNonEmptyString(args.snapshotId)) {
    return { ok: false, error: 'invalid_snapshotId' };
  }

  if (tool === COMPUTER_USE_UNLOCK_SCREEN_TOOL) {
    if (Object.keys(args).length > 0) {
      return { ok: false, error: 'invalid_unlock_arguments' };
    }
    return { ok: true, value: args };
  }

  if (tool === 'click') {
    if (args.smooth !== undefined && typeof args.smooth !== 'boolean') {
      return { ok: false, error: 'invalid_smooth' };
    }
  } else if (tool === KVM_OCU_TOOL.KVM_MSD) {
    const msdCheck = validateKvmMsdPayload({ type: KVM_MSG.MSD, action: 'status', ...args });
    if (!msdCheck.ok) return { ok: false, error: msdCheck.error };
  } else if (tool === KVM_OCU_TOOL.KVM_ATX) {
    const atxCheck = validateKvmAtxPayload({ type: KVM_MSG.ATX, action: 'status', ...args });
    if (!atxCheck.ok) return { ok: false, error: atxCheck.error };
  } else if (tool === 'action_batch') {
    if (args.stopOnWindowChange !== undefined && typeof args.stopOnWindowChange !== 'boolean') {
      return { ok: false, error: 'invalid_stopOnWindowChange' };
    }
    if (args.expectedApp !== undefined && !isNonEmptyString(args.expectedApp)) {
      return { ok: false, error: 'invalid_expectedApp' };
    }
    if (args.expectedWindowTitle !== undefined && !isNonEmptyString(args.expectedWindowTitle)) {
      return { ok: false, error: 'invalid_expectedWindowTitle' };
    }
    if (args.app !== undefined && !isNonEmptyString(args.app)) {
      return { ok: false, error: 'invalid_app' };
    }
    if (args.stepDelayMs !== undefined && parseComputerUseStepDelaySpec(args.stepDelayMs) === null) {
      return { ok: false, error: 'invalid_stepDelayMs' };
    }
    if (args.stepRetries !== undefined && parseComputerUseBatchRetries(args.stepRetries) === null) {
      return { ok: false, error: 'invalid_stepRetries' };
    }
    if (args.retryDelayMs !== undefined && parseComputerUseRetryDelaySpec(args.retryDelayMs) === null) {
      return { ok: false, error: 'invalid_retryDelayMs' };
    }
    if (!Array.isArray(args.steps)
      || args.steps.length === 0
      || args.steps.length > COMPUTER_USE_ACTION_BATCH_MAX_STEPS) {
      return { ok: false, error: 'invalid_steps' };
    }
    for (let i = 0; i < args.steps.length; i += 1) {
      const step = args.steps[i];
      if (!isRecord(step)) return { ok: false, error: `invalid_step:${i}` };
      if (step.delayBeforeMs !== undefined && parseComputerUseStepDelaySpec(step.delayBeforeMs) === null) {
        return { ok: false, error: `invalid_delayBeforeMs:${i}` };
      }
      if (step.retries !== undefined && parseComputerUseBatchRetries(step.retries) === null) {
        return { ok: false, error: `invalid_step_retries:${i}` };
      }
      if (typeof step.tool !== 'string'
        || !(COMPUTER_USE_ACTION_BATCH_ALLOWED_STEP_TOOLS as readonly string[]).includes(step.tool)) {
        return { ok: false, error: `invalid_step_tool:${i}` };
      }
      if (step.arguments !== undefined && !isRecord(step.arguments)) {
        return { ok: false, error: `invalid_step_arguments:${i}` };
      }
      const stepArgs = isRecord(step.arguments) ? step.arguments : {};
      if (step.tool === 'sleep') {
        const sleepErr = validateSleepStep(step, stepArgs, i);
        if (sleepErr) return { ok: false, error: sleepErr };
      } else if (
        (step.tool === 'click'
          || step.tool === 'right_click'
          || step.tool === 'double_click'
          || step.tool === 'triple_click'
          || step.tool === 'middle_click')
        && stepArgs.smooth !== undefined
        && typeof stepArgs.smooth !== 'boolean'
      ) {
        return { ok: false, error: `invalid_smooth:${i}` };
      } else if (step.tool === 'drag' && stepArgs.duration_ms !== undefined) {
        const d = stepArgs.duration_ms;
        if (typeof d !== 'number'
          || !Number.isInteger(d)
          || d < COMPUTER_USE_DRAG_DURATION_MIN_MS
          || d > COMPUTER_USE_DRAG_DURATION_MAX_MS) {
          return { ok: false, error: `invalid_drag_duration_ms:${i}` };
        }
      }
    }
  } else if (tool === 'browser_batch') {
    if (args.cdpEndpoint !== undefined && !isNonEmptyString(args.cdpEndpoint)) {
      return { ok: false, error: 'invalid_cdpEndpoint' };
    }
    if (args.url !== undefined && !isNonEmptyString(args.url)) {
      return { ok: false, error: 'invalid_url' };
    }
    if (args.stepDelayMs !== undefined && parseComputerUseStepDelaySpec(args.stepDelayMs) === null) {
      return { ok: false, error: 'invalid_stepDelayMs' };
    }
    if (args.stepRetries !== undefined && parseComputerUseBatchRetries(args.stepRetries) === null) {
      return { ok: false, error: 'invalid_stepRetries' };
    }
    if (args.retryDelayMs !== undefined && parseComputerUseRetryDelaySpec(args.retryDelayMs) === null) {
      return { ok: false, error: 'invalid_retryDelayMs' };
    }
    if (!Array.isArray(args.steps)
      || args.steps.length === 0
      || args.steps.length > COMPUTER_USE_BROWSER_BATCH_MAX_STEPS) {
      return { ok: false, error: 'invalid_steps' };
    }
    for (let i = 0; i < args.steps.length; i += 1) {
      const step = args.steps[i];
      if (!isRecord(step)) return { ok: false, error: `invalid_step:${i}` };
      if (step.delayBeforeMs !== undefined && parseComputerUseStepDelaySpec(step.delayBeforeMs) === null) {
        return { ok: false, error: `invalid_delayBeforeMs:${i}` };
      }
      if (step.retries !== undefined && parseComputerUseBatchRetries(step.retries) === null) {
        return { ok: false, error: `invalid_step_retries:${i}` };
      }
      if (typeof step.tool !== 'string'
        || !(COMPUTER_USE_BROWSER_BATCH_ALLOWED_STEP_TOOLS as readonly string[]).includes(step.tool)) {
        return { ok: false, error: `invalid_step_tool:${i}` };
      }
      if (step.arguments !== undefined && !isRecord(step.arguments)) {
        return { ok: false, error: `invalid_step_arguments:${i}` };
      }
      const stepArgs = isRecord(step.arguments) ? step.arguments : {};
      if (step.tool === 'sleep') {
        const sleepErr = validateSleepStep(step, stepArgs, i);
        if (sleepErr) return { ok: false, error: sleepErr };
      } else if (step.tool === 'browser_wait_for') {
        if (!isNonEmptyString(stepArgs.selector) && !isNonEmptyString(stepArgs.text)) {
          return { ok: false, error: `invalid_wait_target:${i}` };
        }
        if (stepArgs.timeoutMs !== undefined) {
          const wt = stepArgs.timeoutMs;
          if (typeof wt !== 'number'
            || !Number.isInteger(wt)
            || wt < COMPUTER_USE_BROWSER_WAIT_MIN_MS
            || wt > COMPUTER_USE_BROWSER_WAIT_MAX_MS) {
            return { ok: false, error: `invalid_wait_timeoutMs:${i}` };
          }
        }
        if (stepArgs.pollIntervalMs !== undefined) {
          const pi = stepArgs.pollIntervalMs;
          if (typeof pi !== 'number' || !Number.isInteger(pi) || pi < 25 || pi > 1_000) {
            return { ok: false, error: `invalid_wait_pollIntervalMs:${i}` };
          }
        }
      } else if (step.tool === 'browser_navigate') {
        if (!isNonEmptyString(stepArgs.url)) return { ok: false, error: `invalid_step_url:${i}` };
      } else if (step.tool === 'browser_click') {
        if (!isNonEmptyString(stepArgs.selector) && !isNonEmptyString(stepArgs.text)) {
          return { ok: false, error: `invalid_step_target:${i}` };
        }
      } else if (step.tool === 'browser_fill') {
        if (typeof stepArgs.value !== 'string'
          || (!isNonEmptyString(stepArgs.selector) && !isNonEmptyString(stepArgs.text))) {
          return { ok: false, error: `invalid_step_fill:${i}` };
        }
      } else if (step.tool === 'browser_press') {
        if (!isNonEmptyString(stepArgs.key)) return { ok: false, error: `invalid_step_key:${i}` };
      } else if (step.tool === 'browser_evaluate') {
        if (!isNonEmptyString(stepArgs.script)) return { ok: false, error: `invalid_step_script:${i}` };
      }
    }
  } else if (tool === COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL) {
    if (args.timeoutMs !== undefined) {
      const t = args.timeoutMs;
      if (typeof t !== 'number'
        || !Number.isInteger(t)
        || t < COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MIN_MS
        || t > COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MAX_MS) {
        return { ok: false, error: 'invalid_timeoutMs' };
      }
    }
    if (args.pollIntervalMs !== undefined) {
      const p = args.pollIntervalMs;
      if (typeof p !== 'number'
        || !Number.isInteger(p)
        || p < COMPUTER_USE_WAIT_SCREEN_POLL_MIN_MS
        || p > COMPUTER_USE_WAIT_SCREEN_POLL_MAX_MS) {
        return { ok: false, error: 'invalid_pollIntervalMs' };
      }
    }
    if (args.threshold !== undefined && args.changeThreshold !== undefined && args.threshold !== args.changeThreshold) {
      return { ok: false, error: 'conflicting_threshold' };
    }
    const thresholdRaw = args.threshold !== undefined ? args.threshold : args.changeThreshold;
    if (thresholdRaw !== undefined) {
      if (typeof thresholdRaw !== 'number'
        || !Number.isFinite(thresholdRaw)
        || thresholdRaw < COMPUTER_USE_WAIT_SCREEN_THRESHOLD_MIN
        || thresholdRaw > COMPUTER_USE_WAIT_SCREEN_THRESHOLD_MAX) {
        return { ok: false, error: 'invalid_threshold' };
      }
    }
    if (args.region !== undefined && parseComputerUseScreenRegion(args.region) === null) {
      return { ok: false, error: 'invalid_region' };
    }
  }

  return { ok: true, value: args };
}

const COMPUTER_USE_RECIPE_KEYS = new Set([
  'version',
  'name',
  'tool',
  'arguments',
  'targetOs',
  'observationMode',
  'onEarlyStop',
  'description',
]);

export function validateComputerUseRecipe(raw: unknown): ValidationResult<ComputerUseRecipeV1> {
  if (!isRecord(raw)) return { ok: false, error: 'not_object' };
  for (const key of Object.keys(raw)) {
    if (!COMPUTER_USE_RECIPE_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  }
  if (raw.version !== COMPUTER_USE_RECIPE_VERSION) return { ok: false, error: 'invalid_version' };
  if (!isNonEmptyString(raw.name) || raw.name.trim().length > 128) return { ok: false, error: 'invalid_name' };
  if (typeof raw.tool !== 'string' || !(COMPUTER_USE_RECIPE_TOOLS as readonly string[]).includes(raw.tool)) {
    return { ok: false, error: 'invalid_tool' };
  }
  const tool = raw.tool as ComputerUseRecipeToolName;
  if (!isRecord(raw.arguments)) return { ok: false, error: 'invalid_arguments' };
  if (utf8ByteLength(JSON.stringify(raw.arguments)) > COMPUTER_USE_MAX_ARGUMENT_BYTES) {
    return { ok: false, error: 'arguments_too_large' };
  }
  const argsCheck = validateComputerUseArguments(tool, raw.arguments);
  if (!argsCheck.ok) return argsCheck;
  if (raw.targetOs !== undefined) {
    if (typeof raw.targetOs !== 'string'
      || !(COMPUTER_USE_RECIPE_TARGET_OSES as readonly string[]).includes(raw.targetOs)) {
      return { ok: false, error: 'invalid_targetOs' };
    }
  }
  if (raw.observationMode !== undefined) {
    if (typeof raw.observationMode !== 'string'
      || !(COMPUTER_USE_OBSERVATION_MODES as readonly string[]).includes(raw.observationMode)) {
      return { ok: false, error: 'invalid_observationMode' };
    }
  }
  if (typeof raw.onEarlyStop !== 'string'
    || !(COMPUTER_USE_RECIPE_EARLY_STOP_POLICIES as readonly string[]).includes(raw.onEarlyStop)) {
    return { ok: false, error: 'invalid_onEarlyStop' };
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || utf8ByteLength(raw.description) > 1024) {
      return { ok: false, error: 'invalid_description' };
    }
  }
  return {
    ok: true,
    value: {
      version: COMPUTER_USE_RECIPE_VERSION,
      name: raw.name.trim(),
      tool,
      arguments: raw.arguments,
      ...(raw.targetOs !== undefined ? { targetOs: raw.targetOs as ComputerUseRecipeTargetOs } : {}),
      ...(raw.observationMode !== undefined ? { observationMode: raw.observationMode as ComputerUseObservationMode } : {}),
      onEarlyStop: raw.onEarlyStop as ComputerUseRecipeEarlyStopPolicy,
      ...(raw.description !== undefined ? { description: raw.description } : {}),
    },
  };
}

export function validateComputerUseFrame(raw: unknown): ValidationResult<ComputerUseFrame> {
  if (!isRecord(raw)) return { ok: false, error: 'not_object' };
  for (const key of Object.keys(raw)) if (!COMPUTER_USE_REQUEST_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  if (raw.type !== DAEMON_COMMAND_TYPES.COMPUTER_USE) return { ok: false, error: 'invalid_type' };
  if (typeof raw.correlationId !== 'string' || raw.correlationId.length < 8 || raw.correlationId.length > 128) return { ok: false, error: 'invalid_correlationId' };
  if (!isComputerUseTool(raw.tool)) return { ok: false, error: 'invalid_tool' };
  if (raw.arguments !== undefined && !isRecord(raw.arguments)) return { ok: false, error: 'invalid_arguments' };
  if (raw.arguments !== undefined && utf8ByteLength(JSON.stringify(raw.arguments)) > COMPUTER_USE_MAX_ARGUMENT_BYTES) return { ok: false, error: 'arguments_too_large' };
  const argsCheck = validateComputerUseArguments(raw.tool, raw.arguments);
  if (!argsCheck.ok) return argsCheck;
  const timeoutMs = raw.timeoutMs;
  const maxTimeoutMs = computerUseMaxTimeoutMs(raw.tool);
  if (timeoutMs !== undefined
    && (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < COMPUTER_USE_MIN_TIMEOUT_MS || timeoutMs > maxTimeoutMs)) {
    return { ok: false, error: 'invalid_timeoutMs' };
  }
  const resourceOwner = raw.resourceOwner;
  if (resourceOwner !== undefined) {
    if (!isSessionResourceOwnerIdentity(resourceOwner)) return { ok: false, error: 'invalid_resourceOwner' };
  }
  const uiTreeBlocklist = raw.uiTreeBlocklist;
  if (uiTreeBlocklist !== undefined) {
    if (
      !Array.isArray(uiTreeBlocklist)
      || uiTreeBlocklist.length > UI_TREE_BLOCKLIST_MAX_APPS
      || !uiTreeBlocklist.every((item) => typeof item === 'string'
        && item.trim().length > 0
        && item.trim().length <= UI_TREE_BLOCKLIST_MAX_APP_LENGTH)
    ) {
      return { ok: false, error: 'invalid_uiTreeBlocklist' };
    }
  }
  return {
    ok: true,
    value: {
      type: DAEMON_COMMAND_TYPES.COMPUTER_USE,
      correlationId: raw.correlationId,
      tool: raw.tool,
      ...(raw.arguments !== undefined ? { arguments: raw.arguments } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(resourceOwner !== undefined ? { resourceOwner } : {}),
      ...(uiTreeBlocklist !== undefined ? { uiTreeBlocklist: normalizeUiTreeBlocklistApps(uiTreeBlocklist) } : {}),
    },
  };
}

export function validateComputerUseResultFrame(raw: unknown): ValidationResult<ComputerUseResultFrame> {
  if (!isRecord(raw)) return { ok: false, error: 'not_object' };
  for (const key of Object.keys(raw)) if (!COMPUTER_USE_RESULT_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  if (raw.type !== DAEMON_MSG.COMPUTER_USE_RESULT) return { ok: false, error: 'invalid_type' };
  if (typeof raw.correlationId !== 'string' || raw.correlationId.length < 8 || raw.correlationId.length > 128) return { ok: false, error: 'invalid_correlationId' };
  if (!isComputerUseTool(raw.tool)) return { ok: false, error: 'invalid_tool' };
  if (typeof raw.ok !== 'boolean') return { ok: false, error: 'invalid_ok' };
  if (!Array.isArray(raw.content) || !raw.content.every(isContentItem)) return { ok: false, error: 'invalid_content' };
  const durationMs = raw.durationMs;
  if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0) return { ok: false, error: 'invalid_durationMs' };
  if (raw.error !== undefined && (typeof raw.error !== 'string' || raw.error.length === 0 || utf8ByteLength(raw.error) > COMPUTER_USE_MAX_ERROR_BYTES)) return { ok: false, error: 'invalid_error' };
  if (raw.timedOut !== undefined && typeof raw.timedOut !== 'boolean') return { ok: false, error: 'invalid_timedOut' };
  if (raw.truncated !== undefined && typeof raw.truncated !== 'boolean') return { ok: false, error: 'invalid_truncated' };
  if (raw.ok && raw.error !== undefined) return { ok: false, error: 'success_forbids_error' };
  if (!raw.ok && raw.error === undefined) return { ok: false, error: 'failure_requires_error' };
  return {
    ok: true,
    value: {
      type: DAEMON_MSG.COMPUTER_USE_RESULT,
      correlationId: raw.correlationId,
      ok: raw.ok,
      tool: raw.tool,
      content: raw.content,
      durationMs,
      ...(raw.error !== undefined ? { error: raw.error } : {}),
      ...(raw.timedOut !== undefined ? { timedOut: raw.timedOut } : {}),
      ...(raw.truncated !== undefined ? { truncated: raw.truncated } : {}),
    },
  };
}

export function encodeComputerUseHttpEnvelope(
  outcome: ComputerUseOutcome,
  result?: ComputerUseResult,
  reason?: ComputerUseHttpEnvelope['reason'],
): ComputerUseHttpEnvelope {
  return {
    protocol: COMPUTER_USE_HTTP_PROTOCOL,
    version: COMPUTER_USE_HTTP_ENVELOPE_VERSION,
    outcome,
    ...(result ? { result } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function decodeComputerUseHttpEnvelope(raw: unknown): ValidationResult<ComputerUseHttpEnvelope> {
  if (!isRecord(raw)) return { ok: false, error: 'not_object' };
  for (const key of Object.keys(raw)) if (!COMPUTER_USE_HTTP_ENVELOPE_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  if (raw.protocol !== COMPUTER_USE_HTTP_PROTOCOL) return { ok: false, error: 'invalid_protocol' };
  if (raw.version !== COMPUTER_USE_HTTP_ENVELOPE_VERSION) return { ok: false, error: 'invalid_version' };
  if (typeof raw.outcome !== 'string' || !(COMPUTER_USE_OUTCOMES as readonly string[]).includes(raw.outcome)) return { ok: false, error: 'invalid_outcome' };
  const outcome = raw.outcome as ComputerUseOutcome;
  if (raw.reason !== undefined && (typeof raw.reason !== 'string' || !COMPUTER_USE_HTTP_REASONS.has(raw.reason))) return { ok: false, error: 'invalid_reason' };
  let result: ComputerUseResult | undefined;
  if (raw.result !== undefined) {
    const normalized = validateComputerUseResultFrame({ type: DAEMON_MSG.COMPUTER_USE_RESULT, ...raw.result });
    if (!normalized.ok) return { ok: false, error: `invalid_result:${normalized.error}` };
    const { type: _type, ...rest } = normalized.value;
    result = rest;
  }
  if ((outcome === 'completed' || outcome === 'tool_error') !== Boolean(result)) return { ok: false, error: 'outcome_result_mismatch' };
  if (outcome === 'completed' && result?.ok !== true) return { ok: false, error: 'completed_requires_ok' };
  if (outcome === 'tool_error' && result?.ok !== false) return { ok: false, error: 'tool_error_requires_failure' };
  if ((outcome === 'not_dispatched' || outcome === 'dispatched_no_result') && result) return { ok: false, error: 'pre_result_forbidden' };
  return {
    ok: true,
    value: {
      protocol: COMPUTER_USE_HTTP_PROTOCOL,
      version: COMPUTER_USE_HTTP_ENVELOPE_VERSION,
      outcome,
      ...(result ? { result } : {}),
      ...(raw.reason !== undefined ? { reason: raw.reason as ComputerUseHttpEnvelope['reason'] } : {}),
    },
  };
}

export function computerUseDocs(topic: ComputerUseDocTopic): string {
  switch (topic) {
    case 'overview':
      return [
        'Computer Use controls GUI apps either on the current full imcodes daemon host (machine=local) or on a controlled machine through a typed helper running in the active user desktop session.',
        'The agent never receives shell access for this surface: call computer_use_call with one named tool and JSON arguments. To drive the same deterministic step or batch across a fleet in parallel, pass machines=[...] (1..16 canonical targets, deduplicated) with optional maxConcurrency (1..8, default 4) and continueOnError (default true).',
        'Use dual-channel observation cleanly: prefer native OS/DOM elements first (macOS AXUIElement and Windows UI Automation via accessibility_tree / get_app_state; Chrome/Edge CDP CSS/text selectors via browser_*), and pair them with compressed screenshots (returnStateAfter="snapshot" or includeImage=true) whenever inspecting custom-drawn/Canvas views or diagnosing early-stop failures. Package repeatable deterministic batch sequences as ComputerUseRecipeV1 (validateComputerUseRecipe) for scheduled unattended replay.',
        'OCU 2.0 runs strictly on existing user subscriptions with zero per-usage Realtime/Live video API fees. Default the OCU vision/control loop to low reasoning effort (effort="low") and lightweight subscription models: agy-sdk gemini-4-hydrogen-low (hy low), claude-code-sdk haiku with low reasoning effort (haiku low), or codex-sdk terra with low reasoning effort (terra low).',
        'Keep only a sliding 1-2 recent compressed states/frames in context and combine action+observe into a single turn via returnStateAfter / returnSnapshotAfter, action_batch, and browser_batch.',
        'A request that names a CLI, executable, script, terminal command, or shell operation is not a GUI request. Route it through exec_remote for session-0/SYSTEM, or through shell_session1 only when it genuinely requires the active signed-in user session; never select OCU merely because the target is a Windows machine.',
        'An OCU/helper error proves that the GUI route failed, not that the machine is unauthorized or uncontrollable. If the original intent is a shell command and exec_remote is authorized, use that correct route rather than reporting an authorization refusal.',
        'Target controlled machines use their canonical 10-digit nodeId or complete ^^(nodeId) marker. A deprecated noncanonical legacy ref_name remains accepted only for migration compatibility. When the message already contains a marker, pass either form without calling list_machines first; use list_machines only for discovery or an explicit status request. On full imcodes daemons, machine=local/localhost/self/this controls the daemon host directly. Results are bounded text/image MCP-style content.',
        'When the user asks to use a browser on the daemon host, call computer_use_call with machine=local and the built-in CDP-backed browser_* tools; do not probe for or install a separate Playwright runtime through a shell.',
        'Open Computer Use (OCU) supplies the integrated cross-platform desktop-app control path; browser_* is IM.codes\' separate CDP implementation and should be preferred over coordinate GUI control for web pages.',
      ].join('\n');
    case 'workflow':
      return [
        'Recommended workflow:',
        '1. Use machine=local/localhost/self/this for this daemon host. For a controlled node, pass its canonical 10-digit nodeId or complete ^^(nodeId) marker directly; a deprecated noncanonical legacy ref_name is compatibility-only. Call list_machines only when no exact target is available or the user asks for status.',
        '2. Classify intent before selecting a tool: executable/CLI/script/terminal work uses exec_remote (SYSTEM/session 0), or shell_session1 only for required active-user semantics. Use OCU only for actual GUI interaction.',
        `3. Run OCU visual/control turns on your existing subscription with reasoning effort=${COMPUTER_USE_DEFAULT_MODEL_EFFORT} (agy-sdk: ${COMPUTER_USE_RECOMMENDED_SUBSCRIPTION_LOW_MODELS['agy-sdk']}, claude-code-sdk: ${COMPUTER_USE_RECOMMENDED_SUBSCRIPTION_LOW_MODELS['claude-code-sdk']} low, codex-sdk: ${COMPUTER_USE_RECOMMENDED_SUBSCRIPTION_LOW_MODELS['codex-sdk']} low) and retain only the newest 1-2 compact states/screenshots.`,
        '4. computer_use_docs for the relevant topic/tool details only.',
        '5. computer_use_call tool=list_apps arguments={} to discover app ids.',
        '6. For semantic observation, call computer_use_call tool=accessibility_tree arguments={ app, maxNodes?, maxDepth? }. Native fast reads return a "Snapshot: <snapshotId>" line; when acting by element_index (click/set_value/perform_secondary_action/scroll) after a native observation, pass that snapshotId ({ app, element_index, snapshotId } — omit snapshotId only after an OCU compatibility read such as get_app_state(includeImage=true)). Pure coordinate click ({ app, x, y }) can use the fast path directly when the target is known. Example chain: list_apps({}) -> accessibility_tree({ app }) -> click({ app, element_index, snapshotId }) / set_value({ app, element_index, value, snapshotId }).',
        `7. When performing a known deterministic sequence on the ALREADY VISIBLE window or page (e.g. multi-field form fill, click+type+Enter, or browser_wait_for -> browser_fill -> browser_click), prefer action_batch ({ app?, expectedApp?, expectedWindowTitle?, stopOnWindowChange?: false, stepDelayMs?: ms|[minMs,maxMs], stepRetries?: ${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX}, retryDelayMs?: ms|[minMs,maxMs], returnStateAfter?: "app_state"|"snapshot"|"none", steps: [{ tool: "click", arguments: { app, element_index, snapshotId }, delayBeforeMs?: ms|[minMs,maxMs], retries?: ${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX} }, { tool: "sleep", arguments: { ms: 200 } }, { tool: "type_text", arguments: { text } }, { tool: "press_key", arguments: { key: "Return" } }] }) or browser_batch ({ stepDelayMs?: ms|[minMs,maxMs], stepRetries?: ${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX}, retryDelayMs?: ms|[minMs,maxMs], steps: [{ tool: "browser_wait_for", arguments: { selector, timeoutMs? }, delayBeforeMs?: ms|[minMs,maxMs], retries?: ${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX} }, { tool: "browser_fill", arguments: { selector, value } }, { tool: "browser_click", arguments: { selector } }], returnSnapshotAfter?: true }) with returnStateAfter="app_state" / "snapshot" or returnSnapshotAfter=true so observe+act completes in fewer rounds. Pass stopOnWindowChange=true explicitly when you want per-step foreground/get_app_state verification before each step. Optional stepDelayMs / steps[].delayBeforeMs accepts fixed integer ms (${COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS}..${COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS}) or randomized [minMs, maxMs]; delayBeforeMs overrides stepDelayMs (even 0), while sleep skips automatic stepDelayMs. Optional stepRetries / steps[].retries (${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX}; 0 disables default) and retryDelayMs (${COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS}..${COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS} or [minMs,maxMs], default ${COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS} ms): safe wait/lookup errors (wait_timeout, element_not_found) default to ${COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES} retry, side-effecting steps default to 0, and sleep/abort/deadline/invalid_selector/window_changed/kvm_unavailable never retry. For fleet execution, pass top-level machines: ["<nodeId1>", "<nodeId2>"] (omit machine) with maxConcurrency / continueOnError. NEVER blindly batch coordinates across unshown/unknown pages.`,
        '8. Dual-channel & fleet recipe pattern: capture native elements (AX/UIA/CDP) alongside compressed screenshots (returnStateAfter="snapshot" or includeImage=true with imageFormat/imageQuality/imageMaxWidth) for custom UIs or early-stop self-healing, dispatch across fleets with computer_use_call(machines=[...], maxConcurrency, continueOnError), and save proven sequences as ComputerUseRecipeV1 (tool, observationMode=elements|image|both, onEarlyStop=report|ai_heal) for cron + low-tier recovery.',
        '9. For single-step GUI actions that transition UI, pass returnStateAfter="app_state" / "snapshot" (desktop) or returnSnapshotAfter=true (browser) instead of issuing a separate observe call.',
        '10. For web pages, prefer browser_* / browser_batch tools and pull computer_use_docs topic=browser only when browser automation details are needed.',
        `11. During BIOS/POST/OS-install/reboot waits (especially on AIKVM nodes), call ${COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL} ({ region?, timeoutMs?, pollIntervalMs?, threshold?, includeImage?: false }) instead of polling screenshot repeatedly; it returns zero image bytes while static.`,
        `12. On an already-authorized remote machine, if a Windows/macOS controlled node is locked, proactively call ${COMPUTER_USE_UNLOCK_SCREEN_TOOL} ({}) (never ask for or pass plaintext passwords) and click routine clickable in-scope app/browser/OS permission and confirmation dialogs directly via computer_use_call instead of pausing to ask the user. Pause only if ${COMPUTER_USE_UNLOCK_SCREEN_TOOL} is refused/unconfigured/unsupported, a dialog is genuinely OS-isolated and unreachable (e.g. winsta0\\Winlogon Secure Desktop UAC or an OS-isolated admin password prompt), a CAPTCHA/anti-bot gate appears, or an action is destructive/out-of-scope.`,
      ].join('\n');
    case 'tools':
      return [
        `Available tools: ${COMPUTER_USE_TOOLS.join(', ')}.`,
        `shell_session1: run a bounded shell command in the active logged-in user session through the IPC helper; its requested timeout may be ${COMPUTER_USE_MIN_TIMEOUT_MS.toLocaleString('en-US')}..${COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS.toLocaleString('en-US')} ms (defaults to ${COMPUTER_USE_SHELL_SESSION1_DEFAULT_TIMEOUT_MS.toLocaleString('en-US')} ms). For SYSTEM/session-0 shell use exec_remote instead.`,
        'list_apps: enumerate controllable GUI apps; arguments: {}.',
        'get_app_state: inspect one app/window accessibility tree; arguments: { app, maxNodes?: 1..1500, maxDepth?: 1..80, includeImage?: boolean }. Output shows at most 200 nodes by default; pass maxNodes=1..1500 to bound returned nodes and maxDepth=1..80 to limit collected depth. When bounded, the text ends with "truncated: N nodes omitted". Native fast reads (includeImage=false) also emit "Snapshot: <snapshotId>" so follow-up element_index calls stay bound to that exact tree.',
        'accessibility_tree: read-only semantic UI observation through the signed helper accessibility tree (AX on macOS, UI Automation on Windows, AT-SPI when available); arguments: { app, maxNodes?: 1..1500, maxDepth?: 1..80 }. Emits "Snapshot: <snapshotId>" on native fast paths; permissions or unsupported platforms fall back cleanly or return an actionable error without affecting screenshot/input tools.',
        `click, perform_secondary_action, scroll, drag: pointer/UI actions. Exact args: click { app, element_index, snapshotId? } (only displayed element indexes; { app, element_index } without snapshotId is accepted only when the latest read for that app was a confirmed OCU compatibility read such as get_app_state(includeImage=true); pass snapshotId whenever acting on a native Snapshot) or { app, x, y, button?: "left"|"right"|"middle", clicks?: 1..3, smooth?: false } (mouse_button/click_count also accepted; coordinate click defaults to instant native OS click and uses smooth cursor motion only when smooth=true); perform_secondary_action { app, element_index, snapshotId? }; scroll { app, x?, y?, element_index?, snapshotId?, direction?, amount? }; drag { app, from_x, from_y, to_x, to_y, duration_ms?: ${COMPUTER_USE_DRAG_DURATION_MIN_MS}..${COMPUTER_USE_DRAG_DURATION_MAX_MS} }. Coordinate space: get_app_state / accessibility_tree node frames are screen-absolute coordinates; prefer element_index + snapshotId whenever available. On macOS native app coordinate paths, raw click/move/scroll/drag with { app, x, y } expect window-relative coordinates inside the target window (non-screenCoords). On AIKVM (kvm.aikvm.v1), click/move/scroll/drag x/y are frame coordinates directly (app does not shift origin). On Windows, coordinate drag accepts optional duration_ms=${COMPUTER_USE_DRAG_DURATION_MIN_MS}..${COMPUTER_USE_DRAG_DURATION_MAX_MS} for cursor travel duration; omit it for normal speed.`,
        'type_text, press_key, set_value: keyboard/value actions. Exact args: set_value { app, element_index, value, snapshotId? } ({ app, element_index, value } is accepted only for OCU compatibility reads; pass snapshotId after native Snapshot reads); type_text { app?, text }; press_key { app?, key }.',
        `computer_use_call multi-machine batching: omit machine and pass top-level machines: ["<nodeId1>", "<nodeId2>"] (1..${COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS} canonical targets, deduplicated), maxConcurrency (1..${COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY}, default ${COMPUTER_USE_MULTI_MACHINE_DEFAULT_CONCURRENCY}), and continueOnError (default true; false skips queued unstarted machines after any non-completed machine result). Each machine goes through the full single-machine ACL/authority/timeout pipeline.`,
        `action_batch: fail-closed desktop batch (1..${COMPUTER_USE_ACTION_BATCH_MAX_STEPS} steps). Exact args: { app?, expectedApp?, expectedWindowTitle?, stopOnWindowChange?: false, stepDelayMs?: ${COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS}..${COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS}|[minMs,maxMs], stepRetries?: ${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX}, retryDelayMs?: ${COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS}..${COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS}|[minMs,maxMs], returnStateAfter?: "app_state"|"snapshot"|"none", steps: [{ tool: "click", arguments: { app, element_index, snapshotId }, delayBeforeMs?: ${COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS}..${COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS}|[minMs,maxMs], retries?: ${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX} }, { tool: "sleep", arguments: { ms: 200 } }, { tool: "type_text", arguments: { text } }, { tool: "press_key", arguments: { key: "Return" } }] }. Allowed step tools: ${COMPUTER_USE_ACTION_BATCH_ALLOWED_STEP_TOOLS.join(', ')} (sleep: { ms: ${COMPUTER_USE_BATCH_SLEEP_MIN_MS}..${COMPUTER_USE_BATCH_SLEEP_MAX_MS} }; shell_session1 and nested batches forbidden). stepDelayMs waits between non-sleep steps (skipped on step 0 or before/after sleep); steps[i].delayBeforeMs overrides stepDelayMs (including 0 to disable) and runs before that step's foreground probe. stepRetries / steps[i].retries (${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX}; 0 disables default) and retryDelayMs (default ${COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS} ms): element_not_found defaults to ${COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES} retry, side-effecting failures default to 0, and sleep/abort/deadline/window_changed/invalid_selector/kvm_unavailable never retry. stopOnWindowChange defaults to false for fast batches (pass stopOnWindowChange=true explicitly to require per-step foreground/get_app_state verification); checks optional expectedApp/expectedWindowTitle before every step and aborts remaining steps immediately on guard mismatch, window change (when stopOnWindowChange=true), or failure, returning stoppedEarly/stopReason/completedSteps/failedStepIndex plus trailing native AX/UIA elements and (for "snapshot") compressed screenshot when returnStateAfter="app_state" (default) or "snapshot" (or "none").`,
        `browser_batch: { stepDelayMs?: ms|[minMs,maxMs], stepRetries?: ${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX}, retryDelayMs?: ms|[minMs,maxMs], steps: [{ tool: "browser_wait_for", arguments: { selector, timeoutMs? }, delayBeforeMs?: ms|[minMs,maxMs], retries?: ${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX} }, { tool: "browser_fill", arguments: { selector, value } }, { tool: "browser_click", arguments: { selector } }], returnSnapshotAfter?: true } (see topic=browser for full CDP options).`,
        'Arguments are open-computer-use-compatible. Call accessibility_tree or get_app_state first to find app ids, Snapshot IDs, and element indexes; after a native observation, pass the returned snapshotId with element_index (or re-read with get_app_state(includeImage=true) for legacy index-only OCU compatibility). If a target was omitted, narrow the app/window or increase maxNodes and refresh state. Pure coordinate click may skip state and uses a Windows fast path when possible.',
        'Single-step desktop actions omit screenshots and full UI state by default (returnStateAfter="none") for low-latency control. Pass arguments.returnStateAfter="app_state"|"snapshot" (or includeState=true / includeImage=true; optional imageFormat=jpeg|webp|png, imageQuality=1..100, imageMaxWidth=320..3840) to return the post-action state in the same response. Desktop codecs support jpeg/png natively (webp falls back to image/jpeg with truncated=true and real mimeType=image/jpeg).',
        `GUI and browser methods keep the ${COMPUTER_USE_MIN_TIMEOUT_MS.toLocaleString('en-US')}..${COMPUTER_USE_MAX_TIMEOUT_MS.toLocaleString('en-US')} ms timeout range; only shell_session1 permits up to ${COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS.toLocaleString('en-US')} ms (defaults to ${COMPUTER_USE_SHELL_SESSION1_DEFAULT_TIMEOUT_MS.toLocaleString('en-US')} ms).`,
        `exec_remote accepts timeoutMs=${REMOTE_EXEC_MIN_TIMEOUT_MS}..${REMOTE_EXEC_MAX_TIMEOUT_MS} ms and rejects the unknown timeout field. Also self-limit the command inside command with the target shell/platform timeout facility (for example GNU timeout 30s command).`,
        'kvm_msd, kvm_atx: virtual mass-storage (status, list, upload_url, bind, mount, unmount, remove; cdrom/flash mode) and ATX power control (status, power, power_long, reset) on nodes advertising kvm.aikvm.v1. On kvm.aikvm.v1 nodes without a desktop helper, screenshot and mouse/keyboard actions (click, move, mouse_down, mouse_up, right_click, double_click, triple_click, middle_click, drag, scroll, type, type_text, key, press_key, hold_key) route directly through AIKVM hardware/driver control.',
        `${COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL}: read-only wait polling the existing screenshot path until the screen (or optional {x,y,width,height} region) changes past threshold (0..1, default ${COMPUTER_USE_WAIT_SCREEN_THRESHOLD_DEFAULT}; alias changeThreshold) or timeoutMs (${COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MIN_MS}..${COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MAX_MS}, default ${COMPUTER_USE_WAIT_SCREEN_TIMEOUT_DEFAULT_MS}; pollIntervalMs ${COMPUTER_USE_WAIT_SCREEN_POLL_MIN_MS}..${COMPUTER_USE_WAIT_SCREEN_POLL_MAX_MS}, default ${COMPUTER_USE_WAIT_SCREEN_POLL_DEFAULT_MS}). Returns {ok, changed, timedOut, elapsedMs, samples, baselineHash, lastHash, diffRatio}; includeImage defaults to false (zero base64 bytes while static).`,
        `${COMPUTER_USE_UNLOCK_SCREEN_TOOL}: proactively invoke this with arguments {} whenever an already-authorized Windows or macOS controlled node is on the lock screen (uses its locally stored remote-desktop auto-unlock credential; no arguments allowed; Linux returns unsupported_platform; already-unlocked hosts return alreadyUnlocked=true idempotently). Requires host CLI control + host "Allow MCP auto-unlock" checkbox + authorized group + autoUnlockConfigured=true on target; refused if unconfigured/unauthorized or when machine=local (e.g. host_auto_unlock_disabled, target_auto_unlock_not_configured, host_auto_unlock_revoked, target_auto_unlock_revoked). Ask the user to unlock manually only after refusal/unavailability, and never ask for or pass plaintext passwords.`,
      ].join('\n');
    case 'browser':
      return [
        'Browser control uses Chrome DevTools Protocol (CDP), the mature browser automation protocol used by Chrome/Edge tooling, and is more deterministic for web pages than screen coordinates.',
        'For the current daemon host use computer_use_call with machine=local. browser_* is IM.codes\' built-in CDP path, separate from the integrated Open Computer Use desktop-app path; do not replace it with shell-launched Playwright.',
        'Use browser_open first with url. Optional arguments: channel=chrome|msedge|chromium, executablePath, headless=true|false, noSandbox=false, cdpEndpoint to attach to an existing browser target websocket.',
        'Then use browser_navigate, browser_snapshot, browser_click, browser_fill, browser_press, browser_evaluate, browser_batch, browser_close.',
        `browser_batch: execute 1..${COMPUTER_USE_BROWSER_BATCH_MAX_STEPS} deterministic browser steps over a single persistent CDP WebSocket connection. Allowed step tools: ${COMPUTER_USE_BROWSER_BATCH_ALLOWED_STEP_TOOLS.join(', ')} (sleep ms=${COMPUTER_USE_BATCH_SLEEP_MIN_MS}..${COMPUTER_USE_BATCH_SLEEP_MAX_MS}; optional top-level stepDelayMs or per-step delayBeforeMs in ${COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS}..${COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS} or [minMs,maxMs] with delayBeforeMs overriding stepDelayMs even at 0 and sleep skipping automatic stepDelayMs; optional stepRetries/steps[i].retries ${COMPUTER_USE_BATCH_STEP_RETRIES_MIN}..${COMPUTER_USE_BATCH_STEP_RETRIES_MAX} (0 disables default) and retryDelayMs ${COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS}..${COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS} or [minMs,maxMs], default ${COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS} ms, where wait_timeout/element_not_found default to ${COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES} retry and side-effecting/hard errors default to 0/never; browser_wait_for waits for CSS selector or text up to timeoutMs=${COMPUTER_USE_BROWSER_WAIT_MIN_MS}..${COMPUTER_USE_BROWSER_WAIT_MAX_MS}, default ${COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS} ms). Stops immediately fail-closed on first unrecovered wait timeout or step failure and returns a single trailing browser_snapshot (DOM summary + optional compressed viewport screenshot when includeImage=true, honoring imageFormat/imageQuality/imageMaxWidth within byte caps) when returnSnapshotAfter=true (default true).`,
        'Freshly opened or restarted browsers start on about:blank: never start browser_batch with browser_wait_for(selector) on about:blank (it fails closed at step 0 with wait_timeout). Always call browser_open / browser_navigate to load the target URL first, or place browser_navigate before browser_wait_for with sufficient timeoutMs.',
        'Single-step browser actions (browser_click, browser_fill, browser_press, browser_evaluate) keep returnSnapshotAfter=false by default for backwards compatibility; pass returnSnapshotAfter=true to fold the post-action snapshot into the same call.',
        'Every browser snapshot includes automation.cdpEndpoint, cdpHost, and cdpPort. A local Python/Node script may attach to that loopback CDP endpoint (for example Playwright connect_over_cdp) to run complex logic against the same browser instance instead of launching another browser.',
        'The daemon-managed endpoint listens on 127.0.0.1 only. Coordinate MCP browser calls and external scripts so they do not race, and do not terminate the shared browser until the task is finished.',
        'Selectors are CSS selectors first. For click/fill/wait, the text argument performs visible-text matching; selector falls back to visible-text matching when CSS finds nothing or is invalid, including a text= prefix. Prefer stable CSS selectors. Failures are classified as invalid_selector, element_not_found, or page_exception with a bounded real cause.',
        'Linux without DISPLAY/WAYLAND defaults to headless and uses no-sandbox/dev-shm-safe flags unless noSandbox=false is passed.',
        'browser_open, browser_navigate, and browser_snapshot return url/title, bounded visible text, and common links/buttons/inputs (optional maxNodes=1..1500 default 80, optional maxDepth=1..80 DOM depth from body; marks truncated when omitted). Pass includeImage=true only when visual evidence is needed (browser CDP supports jpeg/png/webp natively); the optional viewport screenshot is delivered as model-visible image content.',
        'Search fallback: Bing /search?q=<keywords>; then Google or DuckDuckGo.',
        'browser_evaluate runs JavaScript in the page, not a shell. Use it for read-only inspection by default; ask before submitting forms, purchases, destructive actions, or externally visible changes.',
      ].join('\n');
    case 'windows':
      return [
        'Windows controlled nodes run the main service as SYSTEM/session 0, but GUI automation must run in the interactive user session.',
        'IM.codes starts a user-session helper with CreateProcessAsUser and talks to it over a private named-pipe IPC channel.',
        'The helper can inspect/control apps in the active desktop; session-0 services are not GUI automation targets.',
        'Windows OCU frames and screenshots use physical pixels. At display scaling above 100%, they can be larger than DPI-virtualized dimensions reported by a DPI-unaware shell; use get_app_state frame coordinates directly rather than rescaling them from GetSystemMetrics output.',
        `The Windows coordinate click/drag fast path is per-monitor DPI-aware so its window origin and OCU local frame remain in the same physical-pixel coordinate space. Coordinate drag accepts duration_ms=${COMPUTER_USE_DRAG_DURATION_MIN_MS}..${COMPUTER_USE_DRAG_DURATION_MAX_MS}.`,
        'Use exec_remote for session-0/SYSTEM commands and computer_use_call tool=shell_session1 for user-session commands.',
      ].join('\n');
    case 'kvm':
      return [
        'AIKVM BIOS / OS Install / Rescue workflow (zero target-network required):',
        '1. Mount ISO via kvm_msd: action=status/list -> upload_url or bind (mode="cdrom" for ISO installers, "flash" for writable USB images) -> mount.',
        '2. Reboot or power-cycle via kvm_atx: action=reset (or power / power_long for cold start/shutdown). Verify status first.',
        '3. Enter BIOS/UEFI Boot Menu: right after reset, send repeated press_key (F2/Del for BIOS Setup; F12/F11/F8/Esc for one-time Boot Menu; F1/F10 on Lenovo/HP) using wait_for_screen_change (includeImage=false, pollIntervalMs=250..500, threshold=0.02) to catch POST/splash transitions without streaming idle frames.',
        '4. UEFI boot selection & install waits: take one screenshot only after wait_for_screen_change reports changed=true to inspect the menu/wizard, navigate with arrow keys + Return, and loop wait_for_screen_change (optionally scoped to the progress bar/status region) during copy/reboot phases so idle screens send zero base64 images.',
        '5. Cleanup after install/rescue completes: call kvm_msd action=unmount (and remove temporary ISO if no longer needed) so subsequent reboots boot the OS disk normally instead of re-entering the installer.',
      ].join('\n');
    case 'safety':
      return [
        'Ask the user before destructive or externally visible actions such as sending messages, deleting data, purchases, or changing account/security settings, and pause for CAPTCHA/anti-bot gates or genuinely OS-isolated unreachable prompts (e.g. Windows Secure Desktop winsta0\\Winlogon UAC or an OS-isolated admin password prompt). On an already-authorized remote machine, handle routine clickable in-scope app/browser/OS permission and confirmation dialogs directly via computer_use_call instead of asking the user to click them.',
        'Never blindly queue coordinate clicks across unshown pages or modal dialogs. Batch only deterministic actions on the already-visible screen, pass stopOnWindowChange=true explicitly (and set expectedApp/expectedWindowTitle when targeting a specific window) when per-step foreground/get_app_state verification is needed, and check the trailing returnStateAfter / returnSnapshotAfter state (elements + screenshot on ai_heal early stop) before continuing.',
        'When running across multiple machines (machines=[...]), duplicate canonical targets are deduplicated and continueOnError=false halts unstarted queued targets cleanly without canceling in-flight requests.',
        'action_batch and browser_batch are GUI_INPUT (execute-class) actions, not read-only; shell_session1 and nested batches are rejected inside action_batch, overall timeoutMs deadline cuts off slow steps, and server audit logs hash/redact all step text/value/script inputs without storing plaintext.',
        `Shell is intentionally split: exec_remote is session-0/SYSTEM; shell_session1 is active-user/session-1. Both are explicit typed methods with bounded JSON arguments/results. exec_remote accepts timeoutMs=${REMOTE_EXEC_MIN_TIMEOUT_MS}..${REMOTE_EXEC_MAX_TIMEOUT_MS} ms and rejects timeout; also put a shell-native timeout in command so the command self-limits.`,
        'If the UI state is ambiguous, call accessibility_tree or get_app_state again instead of guessing.',
        `If a call returns ${UI_TREE_APP_BLOCKED_ERROR_PREFIX}:<app>, UI tree scanning is disabled for that app by the user's blocklist (empty by default). Do not retry accessibility_tree or get_app_state for it; use screenshot or AIKVMbox instead. Inspect or update the list via ${UI_TREE_BLOCKLIST_MCP_TOOLS.GET} / ${UI_TREE_BLOCKLIST_MCP_TOOLS.SET} (modify only when the user explicitly asks).`,
        `${COMPUTER_USE_UNLOCK_SCREEN_TOOL} is EXECUTE-class and gated by the server/host (requires authorized machine, CLI control, host "Allow MCP auto-unlock", and target autoUnlockConfigured=true). Invoke it proactively when an already-authorized Windows/macOS controlled node is locked; ask for manual unlock only if refused, unconfigured, or unsupported. Plaintext unlock passwords are never accepted or transmitted; actually unlocking a locked screen triggers a critical owner push alert and audit entry.`,
      ].join('\n');
  }
}
