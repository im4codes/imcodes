/**
 * Canonical storage keys, prefixes, and database names for auth-scoped
 * persistent caches purged on real logout, account switch, or signed-in
 * primary relay origin change (never on cold-start hydration).
 *
 * Kept dependency-light (imports only zero-dep `local-storage-quota.ts`) so
 * `auth-scope.ts` can sweep even lazy-loaded modules that have not been
 * imported yet when an identity transition fires.
 */
import { FILE_BROWSER_SNAPSHOT_KEY_PREFIX } from '../local-storage-quota.js';
import { SYNCED_PREF_STORAGE_PREFIX } from '@shared/synced-preference.js';
import {
  WORKSPACE_AGGREGATE_ACTIVE_STORAGE_PREFIX,
  WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX,
} from '@shared/workspace-aggregate.js';

export const SERVER_SESSION_INDEX_STORAGE_KEY = 'rcc_session_index_v1';
export const SHARED_SERVER_SESSION_INDEX_STORAGE_KEY = 'rcc_shared_session_index_v1';
export const OWNED_SESSION_STORAGE_PREFIX = 'rcc_session_';
export const SHARED_SESSION_STORAGE_PREFIX = 'rcc_shared_session_';

export const SESSION_LIST_CACHE_STORAGE_KEY = 'imcodes_session_list_cache_v1';

export const COST_LEDGER_STORAGE_KEY = 'rcc_cost_ledger';
export const COST_SESSION_HWM_PREFIX = 'rcc_cost_s_';

export const REPO_PAGE_CACHE_STORAGE_KEY = 'imcodes_repo_page_cache_v1';

export const CODEX_MODEL_STORAGE_KEY = 'imcodes-codex-model';
export const AGY_MODEL_STORAGE_KEY = 'imcodes-agy-model';

export const SUPERVISION_TASK_CONSOLE_CACHE_STORAGE_KEY = 'rcc_supervision_console_cache_v1';

export const TRANSPORT_MODELS_STORAGE_PREFIX = 'imcodes:transport-models:';
export const PUSH_BIND_PROMPTED_STORAGE_PREFIX = 'imcodes.push_bind_prompted:';

export const PENDING_UPLOAD_DB_NAME = 'imcodes_pending_uploads_v2';

export const GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY = 'imcodes.global-task-mode.pinned-brains';
export const GLOBAL_TASK_RECENT_BRAINS_STORAGE_KEY = 'imcodes.global-task-mode.recent-brains';

export const AUTH_SCOPED_LOCAL_STORAGE_EXACT_KEYS: readonly string[] = [
  SERVER_SESSION_INDEX_STORAGE_KEY,
  SHARED_SERVER_SESSION_INDEX_STORAGE_KEY,
  SESSION_LIST_CACHE_STORAGE_KEY,
  COST_LEDGER_STORAGE_KEY,
  REPO_PAGE_CACHE_STORAGE_KEY,
  CODEX_MODEL_STORAGE_KEY,
  AGY_MODEL_STORAGE_KEY,
  SUPERVISION_TASK_CONSOLE_CACHE_STORAGE_KEY,
  GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY,
  GLOBAL_TASK_RECENT_BRAINS_STORAGE_KEY,
];

export const AUTH_SCOPED_LOCAL_STORAGE_PREFIXES: readonly string[] = [
  OWNED_SESSION_STORAGE_PREFIX,
  SHARED_SESSION_STORAGE_PREFIX,
  `${COST_LEDGER_STORAGE_KEY}:`,
  COST_SESSION_HWM_PREFIX,
  `${CODEX_MODEL_STORAGE_KEY}:`,
  `${AGY_MODEL_STORAGE_KEY}:`,
  `${FILE_BROWSER_SNAPSHOT_KEY_PREFIX}:`,
  `${GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY}.v2:`,
  `${GLOBAL_TASK_RECENT_BRAINS_STORAGE_KEY}.v2:`,
  SYNCED_PREF_STORAGE_PREFIX,
  WORKSPACE_AGGREGATE_ACTIVE_STORAGE_PREFIX,
  WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX,
  PUSH_BIND_PROMPTED_STORAGE_PREFIX,
];

export const AUTH_SCOPED_SESSION_STORAGE_PREFIXES: readonly string[] = [
  TRANSPORT_MODELS_STORAGE_PREFIX,
];
