import { describe, expect, it } from 'vitest';
import {
  IMCODES_SEND_CLI_PREFIX,
  formatImcodesSendCommand,
} from '../../shared/imcodes-send.js';

describe('formatImcodesSendCommand', () => {
  it('exports the canonical CLI prefix', () => {
    expect(IMCODES_SEND_CLI_PREFIX).toBe('imcodes send');
  });

  it('returns plain command for safe main and sub-session names', () => {
    expect(formatImcodesSendCommand('deck_cd_brain')).toBe('imcodes send deck_cd_brain');
    expect(formatImcodesSendCommand('deck_sub_pair_auto_0d59225efdaf4e38')).toBe('imcodes send deck_sub_pair_auto_0d59225efdaf4e38');
    expect(formatImcodesSendCommand('deck_app:worker.1-test')).toBe('imcodes send deck_app:worker.1-test');
    expect(formatImcodesSendCommand('  deck_cd_brain  ')).toBe('imcodes send deck_cd_brain');
  });

  it('returns empty string for empty or whitespace-only names', () => {
    expect(formatImcodesSendCommand('')).toBe('');
    expect(formatImcodesSendCommand('   \t\n  ')).toBe('');
  });

  it('wraps names containing whitespace or shell metacharacters in POSIX single quotes', () => {
    expect(formatImcodesSendCommand('my session')).toBe("imcodes send 'my session'");
    expect(formatImcodesSendCommand("deck_a'b")).toBe("imcodes send 'deck_a'\\''b'");
    expect(formatImcodesSendCommand('deck_$(whoami)')).toBe("imcodes send 'deck_$(whoami)'");
    expect(formatImcodesSendCommand('deck_a;rm -rf /')).toBe("imcodes send 'deck_a;rm -rf /'");
    expect(formatImcodesSendCommand('deck_a\nb')).toBe("imcodes send 'deck_a\nb'");
  });
});
