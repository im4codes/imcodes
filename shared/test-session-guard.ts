export interface TestSessionGuardInput {
  name?: string | null;
  projectName?: string | null;
  projectDir?: string | null;
  parentSession?: string | null;
  cwd?: string | null;
}

/**
 * Processes launched by a test harness must use an isolated HOME. Keep this
 * predicate in shared/ so daemon entry points and spawned helpers cannot drift
 * into different definitions of "test process".
 */
export function isTestSessionGuardedEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return (typeof env.VITEST === 'string' && env.VITEST.length > 0)
    || env.NODE_ENV === 'test'
    || env.IMCODES_TEST_MODE === '1'
    || (typeof env.IMCODES_TEST_HOME === 'string' && env.IMCODES_TEST_HOME.length > 0);
}

const SESSION_NAME_PATTERNS: RegExp[] = [
  /^e2e_/i,
  /^deck_e2e/i,
  /^deck_bootmain[a-z0-9-]+_(brain|w\d+)$/i,
  /^deck_modeawaree2e[a-z0-9-]+_(brain|w\d+)$/i,
  /^deck_qwene2e_[a-z0-9]+_brain$/i,
  /^deck_reconntest[a-z0-9-]+_w\d+$/i,
  /^deck_restorecheck[a-z0-9-]+_(brain|w\d+)$/i,
  /^deck_storecheck[a-z0-9-]+_(brain|w\d+)$/i,
  /^deck_shutdown[a-z0-9-]+_(brain|w\d+|probe)$/i,
  /^deck_perflat_[a-z0-9-]+_(brain|w\d+|probe)$/i,
  /^deck_storm_[a-z0-9-]+_(brain|w\d+|probe)$/i,
  /^deck_test_preview_[a-z0-9-]+_(brain|w\d+|probe)$/i,
  /^deck_test_p2p_workflow_[a-z0-9-]+_(brain|w\d+|probe)$/i,
  /^imc_perf_test_[a-z0-9-]+$/i,
  /^imcodes-test-p2p-workflow[-_][a-z0-9-]+$/i,
  /^deck_sub_(?:cxsdk_e2e|cxsdk_effort|ccsdk_minimax_sub)$/i,
  /^deck_sub_e2e_[a-z0-9_-]+$/i,
  // Execution-clone (deck_sub_*) lifecycle TEST sessions. Clone lifecycle tests
  // create ephemeral clones under an explicit, guarded clone-test naming family
  // so a leaked clone is excluded from persistence and reaped on startup. Scoped
  // strictly to the TEST prefix `deck_sub_(e2e_)?execclone_` so REAL production
  // clones (random `deck_sub_<hex>` ids from subSessionName) are NEVER matched.
  /^deck_sub_(?:e2e_)?execclone_[a-z0-9_-]+$/i,
  // test/daemon/task-pairs/pairs-workspace.test.ts fixtures.
  /^deck_wtproj_brain$/i,
  /^deck_sub_wt(?:exec|aud)$/i,
  // test/daemon/lifecycle-worker-session-sync.test.ts legacy fixtures.
  /^deck_existing_(?:brain|w\d+)$/i,
];

/** Queue-only fixture names. Keep separate from isKnownTestSessionName: these
 * names are also used by command-handler tests and must not suppress normal
 * session launch/persistence behavior in an isolated in-memory store. */
const TRANSPORT_QUEUE_FIXTURE_PATTERNS: RegExp[] = [
  /^(?:s1|s2|s-snapshot|alpha|beta|b)$/i,
  /^deck_(?:transport_brain|codex_expired_resend_brain)$/i,
];

const PROJECT_NAME_PATTERNS: RegExp[] = [
  /^bootmain[a-z0-9-]+$/i,
  /^modeawaree2e[a-z0-9-]+$/i,
  /^qwene2e$/i,
  /^reconntest[a-z0-9-]+$/i,
  /^restorecheck[a-z0-9-]+$/i,
  /^storecheck[a-z0-9-]+$/i,
  /^shutdown[a-z0-9-]+$/i,
  /^perflat_[a-z0-9-]+$/i,
  /^storm_[a-z0-9-]+$/i,
  /^imc_perf_test_[a-z0-9-]+$/i,
  /^imcodes-test-preview[-_]/i,
  /^imcodes-test-p2p-workflow[-_]/i,
  /^p2pworkflow[a-z0-9-]+$/i,
  /^e2e[-_]/i,
  /^wtproj$/i,
  /^existing$/i,
];

// Standard OS temp roots plus self-hosted CI runner TMPDIR (`~/.ci-cache/tmp-*`).
// Kept pure (no `node:*` imports) so daemon, server, and web can all share it.
const TEMP_DIR_PREFIX =
  '(?:[/\\\\](?:tmp|temp)[/\\\\]|[/\\\\]var[/\\\\]folders[/\\\\][^/\\\\]+[/\\\\][^/\\\\]+[/\\\\]T[/\\\\]|[/\\\\]\\.ci-cache[/\\\\]tmp(?:-[a-z0-9_-]+)?[/\\\\])';

const PROJECT_DIR_PATTERNS: RegExp[] = [
  new RegExp(`${TEMP_DIR_PREFIX}.*e2e`, 'i'),
  new RegExp(`${TEMP_DIR_PREFIX}.*modeaware`, 'i'),
  new RegExp(`${TEMP_DIR_PREFIX}.*bootmain`, 'i'),
  new RegExp(`${TEMP_DIR_PREFIX}.*(?:deck_)?perflat_[a-z0-9-]+`, 'i'),
  new RegExp(`${TEMP_DIR_PREFIX}.*(?:deck_)?storm_[a-z0-9-]+`, 'i'),
  new RegExp(`${TEMP_DIR_PREFIX}.*imc_perf_test_[a-z0-9-]+`, 'i'),
  new RegExp(`${TEMP_DIR_PREFIX}.*imcodes-test-preview`, 'i'),
  new RegExp(`${TEMP_DIR_PREFIX}.*imcodes-test-p2p-workflow`, 'i'),
  new RegExp(`${TEMP_DIR_PREFIX}.*imc_p2p_wf_test_`, 'i'),
  // Temporary cwd/project dirs used by execution-clone lifecycle TESTS.
  new RegExp(`${TEMP_DIR_PREFIX}.*execclone[-_]`, 'i'),
  new RegExp(`${TEMP_DIR_PREFIX}existing-project(?:[/\\\\]|$)`, 'i'),
  // Explicit IM.codes e2e temp dir family works even under arbitrary custom TMPDIR.
  /[/\\]imcodes-e2e-[a-z0-9_-]+(?:[/\\]|$)/i,
];

function normalize(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function matchesAny(value: string | undefined, patterns: readonly RegExp[]): boolean {
  if (!value) return false;
  return patterns.some((pattern) => pattern.test(value));
}

export function isKnownTestSessionName(value: string | null | undefined): boolean {
  return matchesAny(normalize(value), SESSION_NAME_PATTERNS);
}

export function isTransportQueueFixtureSessionName(value: string | null | undefined): boolean {
  return matchesAny(normalize(value), TRANSPORT_QUEUE_FIXTURE_PATTERNS);
}

export function isKnownTestProjectName(value: string | null | undefined): boolean {
  return matchesAny(normalize(value), PROJECT_NAME_PATTERNS);
}

export function isKnownTestProjectDir(value: string | null | undefined): boolean {
  return matchesAny(normalize(value), PROJECT_DIR_PATTERNS);
}

export function isKnownTestSessionLike(input: TestSessionGuardInput): boolean {
  return (
    isKnownTestSessionName(input.name)
    || isKnownTestProjectName(input.projectName)
    || isKnownTestProjectDir(input.projectDir)
    || isKnownTestSessionName(input.parentSession)
    || isKnownTestProjectDir(input.cwd)
  );
}
