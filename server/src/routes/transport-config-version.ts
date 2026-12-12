export interface CommittedTransportConfigWrite {
  updated?: boolean;
  transportConfigVersion?: number;
  configVersion?: number;
  updated_at?: number | string;
}

/**
 * Extract the monotonic commit-time version produced by the database row write
 * so every server relay forwards the exact commit order verbatim without any
 * post-commit re-allocation or clock/map reordering across delayed async callbacks.
 */
export function extractCommittedTransportConfigVersion(
  result: CommittedTransportConfigWrite | number | boolean | null | undefined,
): number | undefined {
  if (typeof result === 'number') {
    return Number.isFinite(result) ? result : undefined;
  }
  if (!result || typeof result !== 'object') return undefined;
  const raw = result.transportConfigVersion ?? result.configVersion ?? result.updated_at;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}
