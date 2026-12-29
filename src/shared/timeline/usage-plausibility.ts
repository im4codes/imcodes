import {
  isAuthoritativeUsageContextWindowSource,
} from '../../../shared/usage-context-window.js';
import { resolveContextWindow } from '../models/context.js';

export const MAX_CONTEXT_USAGE_OVERRUN_RATIO = 1.05;

/**
 * Shared single-frame plausibility guard used by both timeline trimming
 * (`src/shared/timeline/merge.ts`) and Web usage consumers (`web/src/usage-data.ts`).
 *
 * Provider/preset windows are authoritative (`preferExplicit: true`). Legacy
 * frames without `contextWindowSource` fall back to `resolveContextWindow`'s
 * model-family inference so trimming and rendering always agree on whether a
 * frame is usable.
 */
export function isPlausibleUsagePayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload || typeof payload.inputTokens !== 'number') return false;
  const inputTokens = payload.inputTokens;
  const cacheTokens = typeof payload.cacheTokens === 'number' ? payload.cacheTokens : 0;
  if (!Number.isFinite(inputTokens) || !Number.isFinite(cacheTokens) || inputTokens < 0 || cacheTokens < 0) {
    return false;
  }
  if (typeof payload.contextWindow !== 'number' || !Number.isFinite(payload.contextWindow) || payload.contextWindow <= 0) {
    return true;
  }
  const contextWindow = resolveContextWindow(
    payload.contextWindow,
    typeof payload.model === 'string' ? payload.model : undefined,
    1_000_000,
    { preferExplicit: isAuthoritativeUsageContextWindowSource(payload.contextWindowSource) },
  );
  const total = inputTokens + cacheTokens;
  // Provider context meters describe current prompt/window occupancy, not
  // cumulative billing totals. A live context snapshot cannot materially exceed
  // the window; stale Codex/Cursor builds have emitted cumulative totals that
  // made the UI show impossible values like "1.3M / 1M". Skip those snapshots
  // and fall back to the latest plausible usage/model event.
  return total <= contextWindow * MAX_CONTEXT_USAGE_OVERRUN_RATIO;
}
