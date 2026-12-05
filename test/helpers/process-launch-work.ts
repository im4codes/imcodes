import { expect, vi } from 'vitest';
import { ClaudeCodeDriver } from '../../src/agent/drivers/claude-code.js';
import { CodexDriver } from '../../src/agent/drivers/codex.js';
import * as initialContext from '../../src/daemon/process-initial-context.js';

/** Observe the two ends of the background launch chain for Claude and Codex. */
export function trackProcessLaunchWork(options: { skipPromptPolling?: boolean } = {}) {
  const claude = vi.spyOn(ClaudeCodeDriver.prototype, 'postLaunch');
  const codex = vi.spyOn(CodexDriver.prototype, 'postLaunch');
  const delivery = vi.spyOn(initialContext, 'deliverProcessInitialContext');
  if (options.skipPromptPolling) {
    claude.mockResolvedValue(undefined);
    codex.mockResolvedValue(undefined);
  }

  return {
    async drain(): Promise<void> {
      const launches = [...claude.mock.results, ...codex.mock.results];
      await Promise.allSettled(launches.map(({ value }) => value));
      // Resolving postLaunch starts more async work. Each tracked non-shell
      // launch must reach context delivery before its promise can be awaited.
      await vi.waitFor(() => expect(delivery).toHaveBeenCalledTimes(launches.length), { timeout: 5_000 });
      await Promise.allSettled(delivery.mock.results.map(({ value }) => value));
    },
    restore(): void {
      delivery.mockRestore();
      codex.mockRestore();
      claude.mockRestore();
    },
  };
}
