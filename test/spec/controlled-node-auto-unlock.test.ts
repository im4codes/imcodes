import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSource } from '../helpers/read-source.js';
import {
  CONTROLLED_NODE_AUTO_UNLOCK_ACTION,
  CONTROLLED_NODE_AUTO_UNLOCK_ERROR,
  CONTROLLED_NODE_AUTO_UNLOCK_LIMITS,
  validateControlledNodeAutoUnlockCommand,
  validateControlledNodeAutoUnlockResult,
} from '../../shared/controlled-node-auto-unlock.js';

const REPO_ROOT = resolve(__dirname, '../..');

const TYPE = 'controlled_node.auto_unlock';
const RESULT_TYPE = 'controlled_node.auto_unlock_result';

describe('controlled-node auto unlock contract', () => {
  it('accepts a set that carries a secret and a clear that does not', () => {
    expect(validateControlledNodeAutoUnlockCommand({
      type: TYPE, requestId: 'req-1', action: CONTROLLED_NODE_AUTO_UNLOCK_ACTION.SET, secret: 'hunter2',
    }, TYPE)).toEqual({
      type: TYPE, requestId: 'req-1', action: 'set', secret: 'hunter2',
    });
    expect(validateControlledNodeAutoUnlockCommand({
      type: TYPE, requestId: 'req-2', action: CONTROLLED_NODE_AUTO_UNLOCK_ACTION.CLEAR,
    }, TYPE)).toEqual({ type: TYPE, requestId: 'req-2', action: 'clear' });
  });

  it('never lets a malformed frame clear a working secret or store an empty one', () => {
    // A set without a secret would otherwise store nothing while reporting success.
    expect(validateControlledNodeAutoUnlockCommand({
      type: TYPE, requestId: 'req', action: 'set',
    }, TYPE)).toBeNull();
    expect(validateControlledNodeAutoUnlockCommand({
      type: TYPE, requestId: 'req', action: 'set', secret: '',
    }, TYPE)).toBeNull();
    // A clear carrying a secret is contradictory and is refused rather than guessed.
    expect(validateControlledNodeAutoUnlockCommand({
      type: TYPE, requestId: 'req', action: 'clear', secret: 'hunter2',
    }, TYPE)).toBeNull();
    expect(validateControlledNodeAutoUnlockCommand({
      type: TYPE, requestId: 'req', action: 'wipe',
    }, TYPE)).toBeNull();
    expect(validateControlledNodeAutoUnlockCommand({
      type: 'other', requestId: 'req', action: 'clear',
    }, TYPE)).toBeNull();
    // Unknown keys are refused so a frame cannot smuggle extra instructions.
    expect(validateControlledNodeAutoUnlockCommand({
      type: TYPE, requestId: 'req', action: 'clear', persist: true,
    }, TYPE)).toBeNull();
  });

  it('bounds the secret length', () => {
    const limit = CONTROLLED_NODE_AUTO_UNLOCK_LIMITS.MAX_SECRET_LENGTH;
    expect(validateControlledNodeAutoUnlockCommand({
      type: TYPE, requestId: 'req', action: 'set', secret: 'a'.repeat(limit),
    }, TYPE)).not.toBeNull();
    expect(validateControlledNodeAutoUnlockCommand({
      type: TYPE, requestId: 'req', action: 'set', secret: 'a'.repeat(limit + 1),
    }, TYPE)).toBeNull();
  });

  it('accepts only a boolean-shaped reply and never a secret coming back', () => {
    expect(validateControlledNodeAutoUnlockResult({
      type: RESULT_TYPE, requestId: 'req', ok: true, configured: true,
    }, RESULT_TYPE)).toEqual({
      type: RESULT_TYPE, requestId: 'req', ok: true, configured: true,
    });
    expect(validateControlledNodeAutoUnlockResult({
      type: RESULT_TYPE, requestId: 'req', ok: false, configured: false,
      error: CONTROLLED_NODE_AUTO_UNLOCK_ERROR.UNSUPPORTED_PLATFORM,
    }, RESULT_TYPE)?.error).toBe('unsupported_platform');
    // A node must not be able to echo the stored value back to the Server.
    expect(validateControlledNodeAutoUnlockResult({
      type: RESULT_TYPE, requestId: 'req', ok: true, configured: true, secret: 'hunter2',
    }, RESULT_TYPE)).toBeNull();
    expect(validateControlledNodeAutoUnlockResult({
      type: RESULT_TYPE, requestId: 'req', ok: true, configured: 'yes',
    }, RESULT_TYPE)).toBeNull();
    expect(validateControlledNodeAutoUnlockResult({
      type: RESULT_TYPE, requestId: 'req', ok: true, configured: true, error: 'other',
    }, RESULT_TYPE)).toBeNull();
  });
});

describe('native remote-desktop auto-unlock forwarding and failure contracts', () => {
  it('exposes every WorkerSession method called by Linux PublishStatusFor and forwards auto_unlock_succeeded', () => {
    const workerSrc = readSource(
      resolve(REPO_ROOT, 'native/linux-remote-desktop/linux_remote_desktop_worker_main.cc'),
    );
    const workerSessionStart = workerSrc.indexOf('class WorkerSession {');
    const workerStart = workerSrc.indexOf('class Worker {');
    expect(workerSessionStart).toBeGreaterThan(-1);
    expect(workerStart).toBeGreaterThan(workerSessionStart);
    const workerSessionBody = workerSrc.slice(workerSessionStart, workerStart);

    const publishStart = workerSrc.indexOf('void PublishStatusFor(WorkerSession& session) {');
    const publishEnd = workerSrc.indexOf('WriteLine(status);', publishStart);
    expect(publishStart).toBeGreaterThan(-1);
    expect(publishEnd).toBeGreaterThan(publishStart);
    const publishBody = workerSrc.slice(publishStart, publishEnd);

    const calledMethods = new Set(
      [...publishBody.matchAll(/\bsession\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)].map((m) => m[1]),
    );
    expect(calledMethods.has('auto_unlock_succeeded')).toBe(true);
    for (const method of calledMethods) {
      expect(
        workerSessionBody,
        `WorkerSession must declare ${method}() called by PublishStatusFor`,
      ).toMatch(new RegExp(`\\b${method}\\s*\\(`));
    }
    expect(workerSessionBody).toContain('return session_->auto_unlock_succeeded();');
    expect(publishBody).toContain('status["autoUnlockSucceeded"] = true;');
  });

  it('gates Linux, macOS, and Windows unlocked success on observable input completion and active-unlocked state', () => {
    const linuxSession = readSource(
      resolve(REPO_ROOT, 'native/linux-remote-desktop/linux_remote_desktop_session.cc'),
    );
    expect(linuxSession).toContain('LinuxUnlockState::DidUnlockInputSucceed(');
    expect(linuxSession).toContain('ApplyKey({stamp(), "Enter", false}) == InputResult::kApplied');
    const inputLedgerHeader = readSource(
      resolve(REPO_ROOT, 'native/remote-desktop-common/input_ledger.h'),
    );
    const inputResultRefs = new Set(
      [...linuxSession.matchAll(/\bInputResult::(k[A-Za-z0-9_]+)/g)].map((m) => m[1]),
    );
    expect(inputResultRefs.size).toBeGreaterThan(0);
    const enumBodyMatch = inputLedgerHeader.match(/enum class InputResult\s*:\s*std::uint8_t\s*\{([\s\S]*?)\};/);
    expect(enumBodyMatch).not.toBeNull();
    const declaredInputResults = new Set(
      [...enumBodyMatch![1].matchAll(/\b(k[A-Za-z0-9_]+)\s*,/g)].map((m) => m[1]),
    );
    for (const ref of inputResultRefs) {
      expect(
        declaredInputResults.has(ref),
        `linux_remote_desktop_session.cc references nonexistent InputResult::${ref}`,
      ).toBe(true);
    }
    const gppCheck = [
      '#include "native/remote-desktop-common/input_ledger.h"',
      'using imcodes::remote_desktop::common::InputResult;',
      ...[...inputResultRefs].sort().map((ref) => `constexpr auto test_${ref} = InputResult::${ref};`),
    ].join('\n');
    try {
      execFileSync('g++', ['-std=c++20', '-fsyntax-only', '-I.', '-x', 'c++', '-'], {
        cwd: REPO_ROOT,
        input: gppCheck,
        stdio: 'pipe',
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw error;
    }

    const macWorker = readSource(
      resolve(REPO_ROOT, 'native/macos-remote-desktop/macos_remote_desktop_worker_main.mm'),
    );
    expect(macWorker).toContain('const auto post = [](CGEventRef event) -> bool {');
    expect(macWorker).toContain('if (!post(CGEventCreateKeyboardEvent(nullptr, kReturn, true)))');
    expect(macWorker).toContain('if (!post(CGEventCreateKeyboardEvent(nullptr, kReturn, false)))');
    expect(macWorker).toContain('macos::kNativeSessionStateActiveUnlocked');
    expect(macWorker).toContain('unlock_state_.RecordTypedUnlockResult(on_lock_screen, active_unlocked,');

    const winWorker = readSource(
      resolve(REPO_ROOT, 'native/windows-remote-desktop/worker_main.cc'),
    );
    expect(winWorker).toContain('const bool enter_down_ok = input_.KeyDown(kAutoUnlockOwner, "Enter", false);');
    expect(winWorker).toContain('const bool enter_up_ok = input_.KeyUp(kAutoUnlockOwner, "Enter");');
    expect(winWorker).toContain('if (!enter_down_ok || !enter_up_ok) return false;');
    expect(winWorker).toContain('ShouldMarkUnlockedSecretSuccess(session_locked_, typed_ok,');
  });
});
