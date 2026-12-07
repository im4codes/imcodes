import {
  COMPUTER_USE_SHELL_CONCURRENCY_LIMIT,
  isReadOnlyComputerUseTool,
  validateComputerUseFrame,
  type ComputerUseFrame,
  type ComputerUseResult,
} from '../../shared/computer-use.js';
import { ComputerUseIpcHost } from './computer-use-ipc.js';
import type { ControlledNodeCredential } from './enrollment.js';

export class ComputerUseWorker {
  private readonly host: Pick<ComputerUseIpcHost, 'call' | 'close'>;
  private readonly activeShellCalls = new Set<symbol>();
  private activeGuiActionToken: symbol | null = null;

  constructor(credential?: ControlledNodeCredential, host?: Pick<ComputerUseIpcHost, 'call' | 'close'>) {
    this.host = host ?? new ComputerUseIpcHost({ credential });
  }

  async handle(raw: unknown): Promise<ComputerUseResult | null> {
    const started = Date.now();
    const validation = validateComputerUseFrame(raw);
    if (!validation.ok) return null;
    const frame = validation.value;
    const token = Symbol(frame.correlationId);
    const isShell = frame.tool === 'shell_session1';
    const isReadOnlyGui = !isShell && isReadOnlyComputerUseTool(frame.tool);

    if (isShell) {
      if (this.activeShellCalls.size >= COMPUTER_USE_SHELL_CONCURRENCY_LIMIT) {
        return this.failure(frame, 'computer_use_busy', started);
      }
      this.activeShellCalls.add(token);
    } else if (!isReadOnlyGui) {
      if (this.activeGuiActionToken !== null) {
        return this.failure(frame, 'computer_use_busy', started);
      }
      this.activeGuiActionToken = token;
    }

    try {
      const result = await this.host.call(frame);
      const { type, ...payload } = result;
      void type;
      return payload;
    } catch (error) {
      return this.failure(frame, error instanceof Error ? error.message : String(error), started);
    } finally {
      if (isShell) {
        this.activeShellCalls.delete(token);
      } else if (this.activeGuiActionToken === token) {
        this.activeGuiActionToken = null;
      }
    }
  }

  abortAll(): void {
    this.host.close();
    this.activeShellCalls.clear();
    this.activeGuiActionToken = null;
  }

  private failure(frame: ComputerUseFrame, error: string, started: number): ComputerUseResult {
    return {
      correlationId: frame.correlationId,
      ok: false,
      tool: frame.tool,
      content: [],
      durationMs: Math.max(0, Date.now() - started),
      error: error || 'computer_use_failed',
    };
  }
}
