/** Canonical auto-routing model ID supported by GitHub Copilot CLI/SDK (including Free plans). */
export const COPILOT_AUTO_MODEL_ID = 'auto' as const;

/** Best-known Copilot model IDs used as a cold fallback when the SDK probe is unavailable.
 *  `'auto'` comes first so Free accounts and cold starts default safely. */
export const COPILOT_FALLBACK_MODEL_IDS = [
  COPILOT_AUTO_MODEL_ID,
  'gpt-5.4',
  'gpt-5.4-mini',
  'claude-sonnet-4.6',
  'claude-opus-4.6',
] as const;

/** True when `model` refers to Copilot's `'auto'` model (case-insensitive, trimmed). */
export function isCopilotAutoModel(model: string | null | undefined): boolean {
  return typeof model === 'string' && model.trim().toLowerCase() === COPILOT_AUTO_MODEL_ID;
}
