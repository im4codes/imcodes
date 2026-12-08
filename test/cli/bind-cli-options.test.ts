import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../../src/cli.js';

const { bindFlowMock } = vi.hoisted(() => ({ bindFlowMock: vi.fn(async () => {}) }));

vi.mock('../../src/bind/bind-flow.js', () => ({
  bindFlow: bindFlowMock,
  loadCredentials: vi.fn(async () => null),
}));

describe('imcodes bind CLI option forwarding', () => {
  beforeEach(() => {
    bindFlowMock.mockClear();
  });

  it('documents --skip-controlled-node, --no-controlled-node, and --with-remote-desktop in bind --help', async () => {
    const program = createProgram();
    const out: string[] = [];
    program.configureOutput({ writeOut: (v) => out.push(v), writeErr: () => {} });

    await expect(program.parseAsync(['node', 'imcodes', 'bind', '--help'])).rejects.toMatchObject({
      code: 'commander.helpDisplayed',
      exitCode: 0,
    });

    const help = out.join('');
    expect(help).toContain('--force');
    expect(help).toContain('--skip-controlled-node');
    expect(help).toContain('--no-controlled-node');
    expect(help).toContain('--with-remote-desktop');
  });

  it('forwards defaults cleanly without opt-out or Linux RD opt-in', async () => {
    const program = createProgram();
    await program.parseAsync(['node', 'imcodes', 'bind', 'https://app.example.test/bind/key1', 'dev-box']);
    expect(bindFlowMock).toHaveBeenCalledWith('https://app.example.test/bind/key1', 'dev-box', {
      force: undefined,
      skipControlledNode: false,
      withRemoteDesktop: false,
    });
  });

  it('forwards --skip-controlled-node, --no-controlled-node, --force, and --with-remote-desktop', async () => {
    const p1 = createProgram();
    await p1.parseAsync([
      'node', 'imcodes', 'bind', 'https://app.example.test/bind/key1', '--skip-controlled-node', '--force',
    ]);
    expect(bindFlowMock).toHaveBeenLastCalledWith('https://app.example.test/bind/key1', undefined, {
      force: true,
      skipControlledNode: true,
      withRemoteDesktop: false,
    });

    const p2 = createProgram();
    await p2.parseAsync([
      'node', 'imcodes', 'bind', 'https://app.example.test/bind/key1', '--no-controlled-node',
    ]);
    expect(bindFlowMock).toHaveBeenLastCalledWith('https://app.example.test/bind/key1', undefined, {
      force: undefined,
      skipControlledNode: true,
      withRemoteDesktop: false,
    });

    const p3 = createProgram();
    await p3.parseAsync([
      'node', 'imcodes', 'bind', 'https://app.example.test/bind/key1', '--with-remote-desktop',
    ]);
    expect(bindFlowMock).toHaveBeenLastCalledWith('https://app.example.test/bind/key1', undefined, {
      force: undefined,
      skipControlledNode: false,
      withRemoteDesktop: true,
    });
  });
});
