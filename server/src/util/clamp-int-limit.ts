/**
 * Parses and clamps an untrusted pagination/SQL LIMIT parameter into a finite
 * integer within `[min, max]`, falling back to `defaultValue` when the input
 * is missing, non-numeric, NaN, or infinite.
 */
export function clampIntLimit(raw: unknown, defaultValue: number, min: number, max: number): number {
  const safeDefault = Math.min(Math.max(Math.trunc(defaultValue), min), max);
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return safeDefault;
    num = Number(trimmed);
  } else {
    return safeDefault;
  }
  if (!Number.isFinite(num)) {
    return safeDefault;
  }
  return Math.min(Math.max(Math.trunc(num), min), max);
}
