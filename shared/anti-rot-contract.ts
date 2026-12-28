/**
 * Universal anti-rot & modularity discipline shared by `task_pair_markers_v1`,
 * `audit_convergence_v1`, and the `pairs` Brain duty tables.
 *
 * Single source of truth: every consumer imports from here (directly or via
 * re-export) so contract wording never drifts across modules.
 */

export const TASK_PAIR_ANTI_ROT_RULE: string =
  'Anti-rot & modularity discipline: keep new features, handlers, modals, sub-protocols, and large test suites in focused dedicated modules and test files instead of appending them onto already-large host files (typically ~1,500+ production / ~2,000+ test lines, or any stricter repository-configured threshold or ratchet); leave only thin wiring or registration in host files. Share and reuse constants, schemas, and helpers across boundaries rather than duplicating logic or hardcoded literals. Prefer localized opportunistic extraction when directly modifying a large legacy area; never perform unrequested big-bang rewrites of stable untouched legacy files, and never artificially fragment small cohesive modules. Respect repository-defined line limits, ratchet checks, and static architecture guards when present, without imposing breaking rewrites on legacy repositories that lack them.';

export const TASK_PAIR_ANTI_ROT_TOKEN =
  'keep_new_subdomains_in_focused_modules_thin_host_wiring_share_helpers_no_big_bang_legacy_rewrites' as const;

export const AUDIT_ANTI_ROT_POLICY = {
  rule: 'evaluate modularity and anti-rot proportionally: check whether the change unnecessarily piles new subdomains, features, or large test suites into an already-large host file, or duplicates shared contracts, constants, or helpers across boundaries',
  severityBoundary: 'P0 only when the change violates an explicit brief acceptance criterion, fails a repository-enforced line/ratchet/architecture gate, or introduces concrete defect or drift via duplicated shared contracts; otherwise unnecessary bloat added to an already-large host file without failing an explicit gate is P3 (non-blocking follow-up, never REWORK)',
  legacyGuard: 'never demand unrequested big-bang refactors of stable untouched legacy files, never block legacy repositories solely for pre-existing file size or missing line-count ratchets, and never require artificial micro-splitting of small cohesive modules',
} as const;
