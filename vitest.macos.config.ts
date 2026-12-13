import { defineConfig } from 'vitest/config';
import {
  createDaemonTestProject,
  DAEMON_POOL_OPTIONS,
  DAEMON_TEST_EXCLUDE,
  DAEMON_TEST_INCLUDE,
  MACOS_REMOTE_DESKTOP_SPEC_GLOB,
} from './vitest.config.js';

/**
 * Generic C++ (`clang++`) remote-desktop spec suites compiled on macOS with ASan/UBSan.
 * Consolidated into `daemon-macos-remote-desktop` alongside `macos-remote-desktop-*.test.ts`
 * so native compiler runs live in one job without sacrificing macOS C++ coverage.
 */
export const MACOS_REMOTE_DESKTOP_C_SPEC_FILES = [
  'test/spec/remote-desktop-common-conformance.test.ts',
  'test/spec/remote-desktop-common-data-channel-payload.test.ts',
  'test/spec/remote-desktop-common-transport-session-core.test.ts',
  'test/spec/remote-desktop-encode-speed-governor.test.ts',
  'test/spec/remote-desktop-encoder-description.test.ts',
  'test/spec/remote-desktop-nv12-frame.test.ts',
  'test/spec/remote-desktop-raw-codec-policy.test.ts',
  'test/spec/remote-desktop-raw-frame-conversion.test.ts',
  'test/spec/remote-desktop-raw-video-path.test.ts',
  'test/spec/remote-desktop-static-refresh-policy.test.ts',
  'test/spec/remote-desktop-video-codec-selection.test.ts',
] as const;

export const MACOS_REMOTE_DESKTOP_SPEC_GLOBS = [
  MACOS_REMOTE_DESKTOP_SPEC_GLOB,
  ...MACOS_REMOTE_DESKTOP_C_SPEC_FILES,
];

/**
 * Explicit Windows/Linux OS suites covered by Linux `unit-tests` and Windows CI.
 * Keeps `test/spec/linux-remote-desktop-capability.test.ts` in `daemon-macos-core`
 * because it enforces cross-platform C++ header invariants.
 */
export const MACOS_CORE_NON_MACOS_EXCLUDE = [
  'test/**/windows-*.test.ts',
  'test/node/linux-*.test.ts',
  'test/node/linux-remote-desktop/**',
  'test/spec/linux-remote-desktop-audio.test.ts',
] as const;

/**
 * Verified zero-OS, zero-SQLite (`DatabaseSync`/`session-store`/`context-store`/
 * `createIsolatedSharedContextDb`), zero-`chmod`/executable, zero-symlink, zero-real-spawn,
 * pure platform-independent unit/protocol/mocked suites covered cleanly by Linux `unit-tests`
 * (`vitest.config.ts` untouched). Explicit file lists prevent accidental exclusion of newly added
 * OS/SQLite/POSIX tests and avoid fragile `!negation` globs in Vitest `exclude`.
 */
export const MACOS_CORE_PLATFORM_AGNOSTIC_EXCLUDE = [
  // Slow verified pure-mocked / JSONL / protocol suites (excluding files touching real
  // DatabaseSync/session-store/context-store/createIsolatedSharedContextDb/chmod/POSIX).
  'test/daemon/jsonl-watcher.test.ts',
  'test/daemon/memory-mcp-server.test.ts',
  'test/agent/cursor-acp-provider.test.ts',
  'test/agent/codex-sdk-capacity-retry.test.ts',
  'test/daemon/jsonl-watcher.worker.test.ts',
  'test/daemon/task-pairs/pair-create-runs-in-daemon.test.ts',
  'test/daemon/mcp-extensions-proxy.test.ts',
  'test/daemon/legacy-supervision-off.test.ts',
  'test/daemon/transport-history.test.ts',

  // Pure platform-independent tracker tests.
  'test/tracker/**',

  // Pure platform-independent router tests (keeps tmux/collector contract tests).
  'test/router/command-parser.test.ts',

  // Verified pure files in test/capability/ (keeps capability-service [chmod/exec],
  // capability-sync-windows-durability [POSIX], managed-skill-package [symlink],
  // managed-skill-resolver [git], skill-transfer-archive [symlink]).
  'test/capability/capability-authorization.test.ts',
  'test/capability/capability-blob-http-client.test.ts',
  'test/capability/capability-operation-handler.test.ts',
  'test/capability/capability-operation-journal.test.ts',
  'test/capability/capability-service-adapter.test.ts',
  'test/capability/capability-source-convergence.test.ts',
  'test/capability/capability-sync-runtime.test.ts',
  'test/capability/capability-sync-service.test.ts',
  'test/capability/claude-capability-audit-runner.test.ts',
  'test/capability/local-mcp-store.test.ts',
  'test/capability/managed-skill-index-codec.test.ts',
  'test/capability/managed-skill-provider-lifecycle.test.ts',
  'test/capability/managed-skill-store.test.ts',
  'test/capability/server-capability-service.test.ts',

  // Verified pure protocol/config files in test/context/ (keeps all SQLite/
  // createIsolatedSharedContextDb/symlink/spawn/tokenizer/embedding-real suites).
  'test/context/anti-instruction.test.ts',
  'test/context/backend-fetch-timeout.test.ts',
  'test/context/circuit-breaker.test.ts',
  'test/context/embedding-mode.test.ts',
  'test/context/embedding-server-fallback.test.ts',
  'test/context/embedding-status.test.ts',
  'test/context/embedding-sticky.test.ts',
  'test/context/memory-cite-count.test.ts',
  'test/context/memory-config-validation.test.ts',
  'test/context/memory-config.test.ts',
  'test/context/memory-feature-flags.test.ts',
  'test/context/memory-fingerprint-v1.test.ts',
  'test/context/memory-post11-shared-contracts.test.ts',
  'test/context/memory-render-policy.test.ts',
  'test/context/memory-retention.test.ts',
  'test/context/memory-scope-policy.test.ts',
  'test/context/memory-short-ref.test.ts',
  'test/context/memory-tool-caller-brand.test.ts',
  'test/context/pinned-region-redaction.test.ts',
  'test/context/preferences-trust-origin.test.ts',
  'test/context/proportional-budget.test.ts',
  'test/context/scope-migration.test.ts',
  'test/context/self-learning.test.ts',
  'test/context/shared-context-flags.test.ts',
  'test/context/skill-envelope.test.ts',
  'test/context/skill-precedence.test.ts',
  'test/context/skill-store.test.ts',
  'test/context/summary-compressor-claude-model.test.ts',
  'test/context/summary-compressor-config.test.ts',
  'test/context/summary-compressor-main-thread.test.ts',
  'test/context/summary-compressor-openclaw-auto.test.ts',
  'test/context/summary-compressor-serial.test.ts',
  'test/context/summary-compressor-server-proxy.test.ts',
  'test/context/user-private-scope.test.ts',

  // Verified pure protocol/contract files in test/shared/ (keeps macos-*, darwin,
  // posix, symlink, sqlite, tmux, launchd, codesign, git, execFile/spawn suites;
  // windows-* are already excluded via MACOS_CORE_NON_MACOS_EXCLUDE).
  'test/shared/agent-delegation-markers.test.ts',
  'test/shared/agent-delegation.test.ts',
  'test/shared/agent-skill-references.test.ts',
  'test/shared/alias-expand.test.ts',
  'test/shared/alias-memory-isolation.test.ts',
  'test/shared/alias-types.test.ts',
  'test/shared/app-content-security-policy.test.ts',
  'test/shared/attachment-delivery.test.ts',
  'test/shared/capability-management.test.ts',
  'test/shared/chat-message-origin.test.ts',
  'test/shared/clock-sync.test.ts',
  'test/shared/codex-credit-history.test.ts',
  'test/shared/controlled-node-identity.test.ts',
  'test/shared/controlled-node-ticket-delivery.test.ts',
  'test/shared/controlled-node-worker-refresh.test.ts',
  'test/shared/cron-types.test.ts',
  'test/shared/custom-provider-sdk-agent-types.test.ts',
  'test/shared/daemon-machine-list-contract.test.ts',
  'test/shared/daemon-server-auth.test.ts',
  'test/shared/daemon-stats.test.ts',
  'test/shared/daemon-upgrade.test.ts',
  'test/shared/daemon-user-notices.test.ts',
  'test/shared/delegation-claim.test.ts',
  'test/shared/direct-file-transfer-ipc-limits.test.ts',
  'test/shared/direct-file-transfer-v2.test.ts',
  'test/shared/effort-levels.test.ts',
  'test/shared/execution-clone.test.ts',
  'test/shared/file-browser-sort.test.ts',
  'test/shared/file-kind.test.ts',
  'test/shared/file-transfer-directory-query.test.ts',
  'test/shared/file-transfer-legacy-compat.test.ts',
  'test/shared/fs-transport-contract.test.ts',
  'test/shared/global-task-audit.test.ts',
  'test/shared/html-preview.test.ts',
  'test/shared/imcodes-version-channel.test.ts',
  'test/shared/local-panel-strings.test.ts',
  'test/shared/local-tcp-tunnel.test.ts',
  'test/shared/locale-default-servers.test.ts',
  'test/shared/machine-file-transfer-timeout.test.ts',
  'test/shared/machine-terminal.test.ts',
  'test/shared/mcp-machine-tool-gate.test.ts',
  'test/shared/memory-eligible-event.test.ts',
  'test/shared/memory-mcp-env.test.ts',
  'test/shared/memory-mcp-errors.test.ts',
  'test/shared/memory-mcp-provenance.test.ts',
  'test/shared/memory-noise-patterns.test.ts',
  'test/shared/metrics.test.ts',
  'test/shared/models-options.test.ts',
  'test/shared/openspec-auto-deliver.test.ts',
  'test/shared/openspec-prompt-templates.test.ts',
  'test/shared/p2p-advanced.test.ts',
  'test/shared/p2p-execution-marker.test.ts',
  'test/shared/p2p-workflow-artifacts.test.ts',
  'test/shared/p2p-workflow-library.test.ts',
  'test/shared/p2p-workflow-logic-evaluator.test.ts',
  'test/shared/p2p-workflow-materialize.test.ts',
  'test/shared/p2p-workflow-prompt.test.ts',
  'test/shared/p2p-workflow-protocol.test.ts',
  'test/shared/p2p-workflow-redaction.test.ts',
  'test/shared/p2p-workflow-script.test.ts',
  'test/shared/p2p-workflow-validators-fieldpath.test.ts',
  'test/shared/p2p-workflow-validators.test.ts',
  'test/shared/participant-machine-action-policy.test.ts',
  'test/shared/password-rules.test.ts',
  'test/shared/peer-audit.test.ts',
  'test/shared/platform-types-contract.test.ts',
  'test/shared/postgres-json-safe.test.ts',
  'test/shared/provider-config-import.test.ts',
  'test/shared/provider-error-classifier.test.ts',
  'test/shared/provider-quota-groups.test.ts',
  'test/shared/recall-cap-rule.test.ts',
  'test/shared/remote-desktop-app.test.ts',
  'test/shared/remote-desktop-reference.test.ts',
  'test/shared/remote-desktop-worker-retention.test.ts',
  'test/shared/remote-voice-repetition.test.ts',
  'test/shared/request-failure.test.ts',
  'test/shared/sdk-subagent-status.test.ts',
  'test/shared/send-message-id.test.ts',
  'test/shared/server-icon-label.test.ts',
  'test/shared/server-remark.test.ts',
  'test/shared/session-activity-types.test.ts',
  'test/shared/session-control-commands.test.ts',
  'test/shared/session-display.test.ts',
  'test/shared/session-identity.test.ts',
  'test/shared/session-model.test.ts',
  'test/shared/session-scope.test.ts',
  'test/shared/ssh-target-guidance.test.ts',
  'test/shared/supervision-audit-handoff.test.ts',
  'test/shared/supervision-auditor-recovery.test.ts',
  'test/shared/supervision-device-override.test.ts',
  'test/shared/supervision-task-console.test.ts',
  'test/shared/supervision-task-identity.test.ts',
  'test/shared/tab-sharing.test.ts',
  'test/shared/task-pair-checklist.test.ts',
  'test/shared/task-pair-depends-on-rule.test.ts',
  'test/shared/task-pair-display.test.ts',
  'test/shared/task-pair-multi-phase-cron-rule.test.ts',
  'test/shared/task-pair-split-rule.test.ts',
  'test/shared/task-pair-title-access.test.ts',
  'test/shared/template-prompt-patterns.test.ts',
  'test/shared/terminal-transport-contract.test.ts',
  'test/shared/test-session-guard.test.ts',
  'test/shared/third-party-notices.test.ts',
  'test/shared/timeline-delivery-telemetry.test.ts',
  'test/shared/timeline-marker-scan-cost.test.ts',
  'test/shared/timeline-merge.test.ts',
  'test/shared/timeline-recoverable-errors.test.ts',
  'test/shared/transport-identity-scrub.test.ts',
  'test/shared/transport-queue-privacy.test.ts',
  'test/shared/transport-queue-reducer.test.ts',
  'test/shared/transport-types-contract.test.ts',
  'test/shared/tts-config.test.ts',
  'test/shared/ui-locale.test.ts',
  'test/shared/upload-filename.test.ts',
  'test/shared/user-session-text-caps.test.ts',
  'test/shared/user-status.test.ts',
  'test/shared/voice-hotwords.test.ts',
  'test/shared/webrtc-connectivity.test.ts',
  'test/shared/wire-protocol-contract.test.ts',
  'test/shared/worker-session-snapshot.test.ts',
] as const;

// Standing Vitest config for decomposing macOS CI into general daemon tests and
// heavy native-compiling macOS/common remote-desktop spec tests without changing the
// default root `vitest.config.ts` projects (npm test / coverage / root checks).
export default defineConfig({
  test: {
    poolOptions: DAEMON_POOL_OPTIONS,
    projects: [
      createDaemonTestProject({
        name: 'daemon-macos-core',
        include: DAEMON_TEST_INCLUDE,
        exclude: [
          ...DAEMON_TEST_EXCLUDE,
          ...MACOS_REMOTE_DESKTOP_SPEC_GLOBS,
          ...MACOS_CORE_NON_MACOS_EXCLUDE,
          ...MACOS_CORE_PLATFORM_AGNOSTIC_EXCLUDE,
        ],
      }),
      createDaemonTestProject({
        name: 'daemon-macos-remote-desktop',
        include: MACOS_REMOTE_DESKTOP_SPEC_GLOBS,
        exclude: DAEMON_TEST_EXCLUDE,
      }),
    ],
  },
});
