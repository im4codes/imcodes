/**
 * @vitest-environment jsdom
 */
import { h, render as preactRender } from 'preact';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AskQuestionDialog, AskQuestionDialogDeck, resolveAskQuestionSource, type AskQuestionDeckItem, type PendingQuestion } from '../../src/components/AskQuestionDialog.js';

const translations: Record<string, string> = {
  'askQuestion.waiting': '正在等待你的回答，模型会在 {{seconds}} 秒后自行继续。',
  'askQuestion.fromTab': '来自标签页',
  'askQuestion.fromSubSession': '来自子会话',
  'askQuestion.goToSession': '查看对话',
  'askQuestion.retained': '模型已经继续运行；你仍可在 {{seconds}} 秒内用这个回答打断它。',
  'askQuestion.customPlaceholder': '自定义/补充（可选）',
  'askQuestion.answerPlaceholder': '输入你的回答',
  'askQuestion.dismiss': '关闭',
  'askQuestion.clearSelection': '清除选择',
  'askQuestion.answer': '回答',
  'askQuestion.interrupt': '用此回答打断',
  'openspec.auto.ask.header': 'OpenSpec 自动交付',
  'openspec.auto.ask.needs_human_question': '自动交付需要人工处理：{{reason}} 这个会话接下来要怎么做？',
  'openspec.auto.ask.review_continue': '查看失败原因并手动继续',
  'openspec.auto.ask.review_continue_desc': '发送指令，让代理检查已停止的自动交付、修复问题并回报结果。',
  'openspec.auto.ask.stop_summarize': '停在这里并总结当前状态',
  'openspec.auto.ask.stop_summarize_desc': '让代理停止当前工作，并给出简短交接说明。',
  'openspec.auto.reason.out_of_band_target_session_input': 'Auto Deliver 运行期间执行会话收到了人工输入。',
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const template = translations[key] ?? String(opts?.defaultValue ?? key);
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(opts?.[name] ?? ''));
    },
  }),
}));

function makePending(): PendingQuestion {
  return {
    sessionName: 'deck_sub_1',
    toolUseId: 'run-1:needs-human:1',
    waitMs: 300_000,
    questions: [{
      header: 'OpenSpec Auto Deliver',
      question: 'Auto Deliver stopped with reason "out_of_band_target_session_input". What should happen next in this session?',
      options: [
        {
          label: 'Review the failure and continue manually',
          description: 'Send an instruction to inspect the stopped run, fix the issue, and report back.',
        },
        {
          label: 'Stop here and summarize the current state',
          description: 'Ask the agent to stop active work and provide a concise handoff.',
        },
      ],
    }],
  };
}

describe('AskQuestionDialog', () => {
  afterEach(() => {
    cleanup();
  });

  it('keeps a nonblocking card answerable after both legacy countdown phases without interrupting', async () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const onSubmit = vi.fn();
    try {
      render(<AskQuestionDialog pending={{
        ...makePending(), waitMs: 1000, nonBlocking: true,
        questions: [{ question: 'Review?' }],
      }} onDismiss={onDismiss} onSubmit={onSubmit} />);
      await act(async () => vi.advanceTimersByTimeAsync(600_000));
      expect(onDismiss).not.toHaveBeenCalled();
      expect(screen.queryByText(/用此回答打断/)).toBeNull();
      fireEvent.input(screen.getByRole('textbox'), { target: { value: 'Later answer' } });
      fireEvent.click(screen.getByRole('button', { name: '回答' }));
      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit).toHaveBeenCalledWith('Later answer');
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('localizes Auto Deliver handoff questions and hides machine reason codes', () => {
    render(<AskQuestionDialog pending={makePending()} onDismiss={vi.fn()} onSubmit={vi.fn()} />);

    expect(screen.getByText('OpenSpec 自动交付')).toBeTruthy();
    expect(screen.getByText(/自动交付需要人工处理/)).toBeTruthy();
    expect(screen.getByText(/执行会话收到了人工输入/)).toBeTruthy();
    expect(screen.getByText('查看失败原因并手动继续')).toBeTruthy();
    expect(screen.getByText('停在这里并总结当前状态')).toBeTruthy();
    expect(screen.getByPlaceholderText('自定义/补充（可选）')).toBeTruthy();
    expect(screen.getByRole('button', { name: '关闭' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '回答' })).toBeTruthy();
    expect(screen.queryByText(/out_of_band_target_session_input/)).toBeNull();
    expect(screen.queryByText(/Review the failure/)).toBeNull();
  });

  it('does not submit while an IME is composing, but submits on a normal Enter afterward', () => {
    const onSubmit = vi.fn();
    render(<AskQuestionDialog pending={makePending()} onDismiss={vi.fn()} onSubmit={onSubmit} />);
    const input = screen.getByPlaceholderText('自定义/补充（可选）');

    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13, isComposing: false });
    expect(onSubmit).toHaveBeenCalledWith('[OpenSpec 自动交付] skip');
  });

  it('submits the localized option text shown to the user', () => {
    const onSubmit = vi.fn();
    render(<AskQuestionDialog pending={makePending()} onDismiss={vi.fn()} onSubmit={onSubmit} />);

    fireEvent.click(screen.getByLabelText(/查看失败原因并手动继续/));
    fireEvent.click(screen.getByRole('button', { name: '回答' }));

    expect(onSubmit).toHaveBeenCalledWith('[OpenSpec 自动交付] 查看失败原因并手动继续');
  });

  it('displays main tab source label and handles Go to chat without dismissing', () => {
    const onJumpToSession = vi.fn();
    const onDismiss = vi.fn();
    const { rerender } = render(
      <AskQuestionDialog
        pending={{ ...makePending(), sessionName: 'deck_beta_brain' }}
        sourceServerLabel="k1-srv"
        sourceLabel="Beta Repo"
        sourceKind="tab"
        onJumpToSession={onJumpToSession}
        onDismiss={onDismiss}
        onSubmit={vi.fn()}
      />,
    );

    expect(screen.getByText('来自标签页')).toBeTruthy();
    const sourceEl = screen.getByText('k1-srv › Beta Repo');
    expect(sourceEl.getAttribute('title')).toBe('k1-srv › Beta Repo');
    const jumpBtn = screen.getByRole('button', { name: '查看对话' });
    fireEvent.click(jumpBtn);
    expect(onJumpToSession).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();

    rerender(
      <AskQuestionDialog
        pending={{ ...makePending(), sessionName: 'deck_beta_brain' }}
        sourceServerLabel="   "
        sourceLabel="Beta Repo"
        sourceKind="tab"
        onDismiss={onDismiss}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('Beta Repo').getAttribute('title')).toBe('Beta Repo');
  });

  it('displays parent › sub-session source label and handles missing parent cleanly', () => {
    const { rerender } = render(
      <AskQuestionDialog
        pending={makePending()}
        sourceServerLabel="mini"
        sourceLabel="Worker Alpha"
        sourceParentLabel="Main Tab"
        sourceKind="subsession"
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    expect(screen.getByText('来自子会话')).toBeTruthy();
    expect(screen.getByText('mini › Main Tab › Worker Alpha').getAttribute('title')).toBe('mini › Main Tab › Worker Alpha');

    rerender(
      <AskQuestionDialog
        pending={makePending()}
        sourceServerLabel="mini"
        sourceLabel="Worker Alpha"
        sourceKind="subsession"
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('mini › Worker Alpha').getAttribute('title')).toBe('mini › Worker Alpha');

    rerender(
      <AskQuestionDialog
        pending={makePending()}
        sourceLabel="Worker Alpha"
        sourceKind="subsession"
        onDismiss={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText('Worker Alpha')).toBeTruthy();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });

  it('resolveAskQuestionSource prefers readable labels/projects, includes trimmed serverLabel when provided, and stays backward compatible', () => {
    const sessions = [
      { name: 'deck_alpha_brain', label: 'Alpha Tab', project: 'alpha-repo' },
      { name: 'deck_beta_brain', label: null, project: 'beta-repo' },
      { name: 'deck_raw_brain', label: null, project: null },
    ];
    const subSessions = [
      { sessionName: 'deck_sub_1', label: 'Reviewer', parentSession: 'deck_alpha_brain' },
      { sessionName: 'deck_sub_2', label: null, parentSession: 'deck_missing_brain' },
    ];

    expect(resolveAskQuestionSource('deck_alpha_brain', sessions, subSessions)).toEqual({
      kind: 'tab',
      label: 'Alpha Tab',
    });
    expect(resolveAskQuestionSource('deck_alpha_brain', sessions, subSessions, '  srv-prod  ')).toEqual({
      kind: 'tab',
      label: 'Alpha Tab',
      serverLabel: 'srv-prod',
    });
    expect(resolveAskQuestionSource('deck_alpha_brain', sessions, subSessions, '   ')).toEqual({
      kind: 'tab',
      label: 'Alpha Tab',
    });
    expect(resolveAskQuestionSource('deck_beta_brain', sessions, subSessions)).toEqual({
      kind: 'tab',
      label: 'beta-repo',
    });
    expect(resolveAskQuestionSource('deck_raw_brain', sessions, subSessions)).toEqual({
      kind: 'tab',
      label: 'Brain',
    });
    expect(resolveAskQuestionSource('deck_sub_1', sessions, subSessions)).toEqual({
      kind: 'subsession',
      label: 'Reviewer',
      parentLabel: 'Alpha Tab',
    });
    expect(resolveAskQuestionSource('deck_sub_1', sessions, subSessions, 'k1-srv')).toEqual({
      kind: 'subsession',
      label: 'Reviewer',
      parentLabel: 'Alpha Tab',
      serverLabel: 'k1-srv',
    });
    expect(resolveAskQuestionSource('deck_sub_2', sessions, subSessions, 'k1-srv')).toEqual({
      kind: 'subsession',
      label: 'Worker',
      serverLabel: 'k1-srv',
    });
  });

  it('renders indicator + stacked content wrapper and updates selected visual class on label/description click', () => {
    const onSubmit = vi.fn();
    const pending: PendingQuestion = {
      sessionName: 'deck_sub_1',
      toolUseId: 'tu-dialog-multi',
      waitMs: 300_000,
      questions: [
        {
          header: 'Single',
          question: 'Pick one',
          options: [
            { label: 'One', description: 'First detail' },
            { label: 'Two', description: 'Second detail' },
          ],
        },
        {
          header: 'Multi',
          question: 'Pick many',
          multiSelect: true,
          options: [
            { label: 'Red', description: 'Warm' },
            { label: 'Blue', description: 'Cool' },
          ],
        },
      ],
    };

    const { container } = render(<AskQuestionDialog pending={pending} onDismiss={vi.fn()} onSubmit={onSubmit} />);
    const options = Array.from(container.querySelectorAll('label.ask-option'));
    expect(options.length).toBe(4);
    expect(options[0]!.querySelector('.ask-option-indicator.is-radio')).not.toBeNull();
    expect(options[2]!.querySelector('.ask-option-indicator.is-checkbox')).not.toBeNull();
    expect(options[0]!.querySelector('.ask-option-content .ask-option-label')).not.toBeNull();
    expect(options[0]!.querySelector('.ask-option-content .ask-option-desc')).not.toBeNull();

    fireEvent.click(screen.getByText('Second detail'));
    expect(options[1]!.classList.contains('ask-option-selected')).toBe(true);
    expect(options[0]!.classList.contains('ask-option-selected')).toBe(false);

    fireEvent.click(screen.getByText('Red'));
    fireEvent.click(screen.getByText('Blue'));
    expect(options[2]!.classList.contains('ask-option-selected')).toBe(true);
    expect(options[3]!.classList.contains('ask-option-selected')).toBe(true);

    fireEvent.click(screen.getByText('Red'));
    expect(options[2]!.classList.contains('ask-option-selected')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '回答' }));
    expect(onSubmit).toHaveBeenCalledWith('[Single] Two\n[Multi] Blue');
  });

  it('auto-preselects recommended options on mount and toolUseId reset, supports immediate submit, and preserves manual changes across countdown ticks', async () => {
    vi.useFakeTimers();
    try {
      const onSubmit = vi.fn();
      const pendingRecommended: PendingQuestion = {
        sessionName: 'deck_sub_1',
        toolUseId: 'tu-rec-1',
        waitMs: 60_000,
        questions: [
          {
            header: 'Deploy',
            question: 'Which environment?',
            options: [
              { label: 'Not recommended' },
              { label: '(Recommended) Staging' },
              { label: 'Production (Recommended)' },
            ],
          },
          {
            header: 'Checks',
            question: 'Include checks?',
            multiSelect: true,
            options: [
              { label: 'Unit tests (Recommended)' },
              { label: 'Skip checks' },
              { label: '（推荐）Typecheck' },
            ],
          },
          {
            header: 'Plain',
            question: 'No recommendation here',
            options: [{ label: 'Alpha' }, { label: 'Beta' }],
          },
        ],
      };

      const { container, rerender } = render(
        <AskQuestionDialog pending={pendingRecommended} onDismiss={vi.fn()} onSubmit={onSubmit} />,
      );

      const radios = Array.from(container.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
      expect(radios.map((r) => r.checked)).toEqual([false, true, false, false, false]);

      const checkboxes = Array.from(container.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
      expect(checkboxes.map((c) => c.checked)).toEqual([true, false, true]);

      // One-click Answer immediately submits the auto-preselected recommended choices
      fireEvent.click(screen.getByRole('button', { name: '回答' }));
      expect(onSubmit).toHaveBeenLastCalledWith(
        '[Deploy] (Recommended) Staging\n[Checks] Unit tests (Recommended), （推荐）Typecheck\n[Plain] skip',
      );

      // User manually overrides selection; 1s countdown ticks must NOT reset user choice
      fireEvent.click(radios[0]!);
      fireEvent.click(checkboxes[0]!); // toggle off first multi-select option
      await vi.advanceTimersByTimeAsync(3500);
      expect((container.querySelectorAll('input[type="radio"]')[0] as HTMLInputElement).checked).toBe(true);
      expect((container.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement).checked).toBe(false);
      expect((container.querySelectorAll('input[type="checkbox"]')[2] as HTMLInputElement).checked).toBe(true);

      // Switching to a new toolUseId resets cleanly to the new question's recommended default
      const pendingNext: PendingQuestion = {
        sessionName: 'deck_sub_1',
        toolUseId: 'tu-rec-2',
        waitMs: 60_000,
        questions: [
          {
            header: 'Cleanup',
            question: 'Confirm?',
            options: [{ label: '继续（推荐）' }, { label: '取消' }],
          },
        ],
      };
      rerender(<AskQuestionDialog pending={pendingNext} onDismiss={vi.fn()} onSubmit={onSubmit} />);
      const nextRadios = Array.from(container.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
      expect(nextRadios.map((r) => r.checked)).toEqual([true, false]);

      // Pressing Enter on custom input submits the recommended selection immediately
      fireEvent.keyDown(screen.getByPlaceholderText('自定义/补充（可选）'), {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        isComposing: false,
      });
      expect(onSubmit).toHaveBeenLastCalledWith('[Cleanup] 继续（推荐）');

      // P0 #1: Single-select recommended option can be cleared via keyboard-accessible Clear button so custom text submits alone
      const clearBtn = screen.getByRole('button', { name: '清除选择' });
      fireEvent.click(clearBtn);
      const clearedRadios = Array.from(container.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
      expect(clearedRadios.every((r) => !r.checked)).toBe(true);
      expect(screen.queryByRole('button', { name: '清除选择' })).toBeNull();
      const customInput = screen.getByPlaceholderText('自定义/补充（可选）') as HTMLInputElement;
      fireEvent.input(customInput, { target: { value: '自定义部署步骤' } });
      fireEvent.click(screen.getByRole('button', { name: '回答' }));
      expect(onSubmit).toHaveBeenLastCalledWith('[Cleanup] 自定义部署步骤');

      // P0 #2: Same toolUseId and same question count with moved/added recommended options resets selection cleanly
      rerender(
        <AskQuestionDialog
          pending={{
            sessionName: 'deck_sub_1',
            toolUseId: 'tu-same-id',
            waitMs: 60_000,
            questions: [
              {
                header: 'Mode',
                question: 'Pick mode',
                options: [{ label: '(Recommended) Fast' }, { label: 'Safe' }],
              },
            ],
          }}
          onDismiss={vi.fn()}
          onSubmit={onSubmit}
        />,
      );
      expect(
        Array.from(container.querySelectorAll('input[type="radio"]')).map((r) => (r as HTMLInputElement).checked),
      ).toEqual([true, false]);

      // Update options under the SAME toolUseId & length moving recommendation to index 1
      rerender(
        <AskQuestionDialog
          pending={{
            sessionName: 'deck_sub_1',
            toolUseId: 'tu-same-id',
            waitMs: 60_000,
            questions: [
              {
                header: 'Mode',
                question: 'Pick mode',
                options: [{ label: 'Fast' }, { label: '(Recommended) Safe' }],
              },
            ],
          }}
          onDismiss={vi.fn()}
          onSubmit={onSubmit}
        />,
      );
      expect(
        Array.from(container.querySelectorAll('input[type="radio"]')).map((r) => (r as HTMLInputElement).checked),
      ).toEqual([false, true]);
      fireEvent.click(screen.getByRole('button', { name: '回答' }));
      expect(onSubmit).toHaveBeenLastCalledWith('[Mode] (Recommended) Safe');

      // Same toolUseId & length transitioning from unrecommended -> recommended preselects new recommendation
      rerender(
        <AskQuestionDialog
          pending={{
            sessionName: 'deck_sub_1',
            toolUseId: 'tu-add-rec',
            waitMs: 60_000,
            questions: [
              {
                header: 'Target',
                question: 'Choose target',
                options: [{ label: 'A' }, { label: 'B' }],
              },
            ],
          }}
          onDismiss={vi.fn()}
          onSubmit={onSubmit}
        />,
      );
      expect(
        Array.from(container.querySelectorAll('input[type="radio"]')).map((r) => (r as HTMLInputElement).checked),
      ).toEqual([false, false]);
      rerender(
        <AskQuestionDialog
          pending={{
            sessionName: 'deck_sub_1',
            toolUseId: 'tu-add-rec',
            waitMs: 60_000,
            questions: [
              {
                header: 'Target',
                question: 'Choose target',
                options: [{ label: 'A' }, { label: '（推荐）B' }],
              },
            ],
          }}
          onDismiss={vi.fn()}
          onSubmit={onSubmit}
        />,
      );
      expect(
        Array.from(container.querySelectorAll('input[type="radio"]')).map((r) => (r as HTMLInputElement).checked),
      ).toEqual([false, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('immediately submits the updated recommendation and text defaults on the first render BEFORE post-paint useEffect flushes', () => {
    const onSubmit = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      preactRender(
        <AskQuestionDialog
          pending={{
            sessionName: 'deck_sub_1',
            toolUseId: 'tu-pre-effect',
            waitMs: 60_000,
            questions: [
              {
                header: 'Mode',
                question: 'Pick mode',
                options: [{ label: '(Recommended) Fast' }, { label: 'Safe' }],
              },
            ],
          }}
          onDismiss={vi.fn()}
          onSubmit={onSubmit}
        />,
        host,
      );

      // Update options under same toolUseId + question count WITHOUT flushing Preact post-paint useEffect
      preactRender(
        <AskQuestionDialog
          pending={{
            sessionName: 'deck_sub_1',
            toolUseId: 'tu-pre-effect',
            waitMs: 60_000,
            questions: [
              {
                header: 'Mode',
                question: 'Pick mode',
                options: [{ label: 'Fast' }, { label: '(Recommended) Safe' }],
              },
            ],
          }}
          onDismiss={vi.fn()}
          onSubmit={onSubmit}
        />,
        host,
      );

      // Synchronously verify new label is in DOM, new recommended radio is checked, and click Answer immediately
      expect(host.textContent).toContain('(Recommended) Safe');
      const radios = Array.from(host.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
      expect(radios.map((r) => r.checked)).toEqual([false, true]);
      const submitBtn = host.querySelector('button.ask-btn-submit') as HTMLButtonElement;
      submitBtn.click();
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith('[Mode] (Recommended) Safe');
    } finally {
      preactRender(null, host);
      host.remove();
    }
  });

  it('keeps a manual clear and custom input made before delayed post-paint useEffect flushes across effect and re-render', async () => {
    const onSubmit = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      preactRender(
        <AskQuestionDialog
          pending={{
            sessionName: 'deck_sub_1',
            toolUseId: 'tu-pre-clear-effect',
            waitMs: 60_000,
            questions: [
              {
                header: 'Mode',
                question: 'Pick mode',
                options: [{ label: '(Recommended) Fast' }, { label: 'Safe' }],
              },
            ],
          }}
          onDismiss={vi.fn()}
          onSubmit={onSubmit}
        />,
        host,
      );

      // Update options under same toolUseId + question count WITHOUT flushing post-paint useEffect
      preactRender(
        <AskQuestionDialog
          pending={{
            sessionName: 'deck_sub_1',
            toolUseId: 'tu-pre-clear-effect',
            waitMs: 60_000,
            questions: [
              {
                header: 'Mode',
                question: 'Pick mode',
                options: [{ label: 'Fast' }, { label: '(Recommended) Safe' }],
              },
            ],
          }}
          onDismiss={vi.fn()}
          onSubmit={onSubmit}
        />,
        host,
      );

      // Clear selection and type custom text BEFORE delayed post-paint useEffect executes
      const clearBtn = host.querySelector('button.ask-btn-clear') as HTMLButtonElement;
      expect(clearBtn).not.toBeNull();
      clearBtn.click();
      const input = host.querySelector('input.ask-custom-input') as HTMLInputElement;
      fireEvent.input(input, { target: { value: 'custom only' } });

      // Flush delayed post-paint useEffect + re-render
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      const radiosAfterEffect = Array.from(host.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
      expect(radiosAfterEffect.every((r) => !r.checked)).toBe(true);
      expect(host.querySelector('button.ask-btn-clear')).toBeNull();

      (host.querySelector('button.ask-btn-submit') as HTMLButtonElement).click();
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith('[Mode] custom only');
    } finally {
      preactRender(null, host);
      host.remove();
    }
  });

  it('keeps single-question single-card modal free of pager chrome and multi-question grid', () => {
    const { container } = render(<AskQuestionDialog pending={makePending()} onDismiss={vi.fn()} onSubmit={vi.fn()} />);

    expect(container.querySelector('.ask-pager-controls')).toBeNull();
    expect(container.querySelector('.ask-questions-grid')).toBeNull();
    expect(container.querySelector('.ask-dialog.is-multi-questions')).toBeNull();
    expect(container.querySelector('.ask-dialog-deck')).toBeNull();
  });

  it('renders multi-question single card side-by-side grid + mobile pager preserving selections and pre-selected recommendations across switches', () => {
    const onSubmit = vi.fn();
    const multiPending: PendingQuestion = {
      sessionName: 'deck_sub_1',
      toolUseId: 'tu-multi-q',
      waitMs: 60_000,
      questions: [
        {
          header: 'Framework',
          question: 'Pick framework',
          options: [{ label: 'React' }, { label: 'Preact' }],
        },
        {
          header: 'Notes',
          question: 'Extra notes',
        },
        {
          header: 'Deploy',
          question: 'Deploy target?',
          options: [{ label: '(Recommended) Canary' }, { label: 'Prod' }],
        },
      ],
    };

    const { container } = render(
      <AskQuestionDialog pending={multiPending} onDismiss={vi.fn()} onSubmit={onSubmit} />,
    );

    expect(container.querySelector('.ask-dialog.is-multi-questions')).not.toBeNull();
    const grid = container.querySelector('.ask-questions-grid.is-multi')!;
    expect(grid).not.toBeNull();
    expect(grid.getAttribute('data-active-index')).toBe('0');
    expect(container.querySelector('.ask-question-pager .ask-pager-counter')?.textContent).toBe('1 / 3');

    const prevBtn = container.querySelector('.ask-question-pager .ask-pager-btn.is-prev') as HTMLButtonElement;
    const nextBtn = container.querySelector('.ask-question-pager .ask-pager-btn.is-next') as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);

    // Choose Preact on Q1, switch to Q2 and enter text, switch to Q3
    fireEvent.click(screen.getByLabelText('Preact'));
    fireEvent.click(nextBtn);
    expect(container.querySelector('.ask-question-pager .ask-pager-counter')?.textContent).toBe('2 / 3');
    expect(grid.getAttribute('data-active-index')).toBe('1');
    expect(prevBtn.disabled).toBe(false);

    const noteInput = container.querySelectorAll('input.ask-custom-input')[1] as HTMLInputElement;
    fireEvent.input(noteInput, { target: { value: 'keep canary safe' } });

    fireEvent.click(nextBtn);
    expect(container.querySelector('.ask-question-pager .ask-pager-counter')?.textContent).toBe('3 / 3');
    expect(nextBtn.disabled).toBe(true);

    // Submit while on Q3 -> Q1 Preact, Q2 text, and Q3 pre-selected Recommended Canary all submit together
    fireEvent.click(container.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(
      '[Framework] Preact\n[Notes] keep canary safe\n[Deploy] (Recommended) Canary',
    );
  });

  it('renders multiple concurrent session cards side-by-side / swipeable deck with independent state and safe index clamp on dismiss', () => {
    const submit1 = vi.fn();
    const dismiss1 = vi.fn();
    const submit2 = vi.fn();
    const dismiss2 = vi.fn();

    const makeItem = (
      id: string,
      sessionName: string,
      sourceLabel: string,
      header: string,
      onSubmit: (a: string) => void,
      onDismiss: () => void,
      sourceServerLabel?: string,
    ): AskQuestionDeckItem => ({
      pending: {
        sessionName,
        toolUseId: id,
        waitMs: 60_000,
        questions: [{
          header,
          question: `Question for ${header}`,
          options: [{ label: 'Option A' }, { label: 'Option B' }],
        }],
      },
      sourceServerLabel,
      sourceLabel,
      sourceKind: sessionName.startsWith('deck_sub_') ? 'subsession' : 'tab',
      onSubmit,
      onDismiss,
    });

    const item1 = makeItem('tu-card-1', 'deck_alpha_brain', 'Alpha', 'Auth', submit1, dismiss1, 'srv-a');
    const item2 = makeItem('tu-card-2', 'deck_sub_w1', 'Worker 1', 'DB', submit2, dismiss2, 'srv-b');

    const { container, rerender } = render(<AskQuestionDialogDeck items={[item1, item2]} />);
    expect(container.querySelector('.ask-dialog-overlay.has-multi-cards')).not.toBeNull();
    expect(container.querySelector('.ask-dialog-deck.is-multi-cards')).not.toBeNull();
    expect(container.querySelectorAll('.ask-dialog.in-deck').length).toBe(2);
    expect(container.querySelector('.ask-dialog[data-tool-use-id="tu-card-1"] .ask-source-name')?.textContent).toBe('srv-a › Alpha');
    expect(container.querySelector('.ask-dialog[data-tool-use-id="tu-card-2"] .ask-source-name')?.textContent).toBe('srv-b › Worker 1');

    const deckCounter = container.querySelector('.ask-deck-pager .ask-pager-counter')!;
    expect(deckCounter.textContent).toBe('1 / 2');
    const deckNext = container.querySelector('.ask-deck-pager .ask-pager-btn.is-next') as HTMLButtonElement;
    fireEvent.click(deckNext);
    expect(deckCounter.textContent).toBe('2 / 2');
    expect(container.querySelector('.ask-deck-track')?.getAttribute('data-active-index')).toBe('1');

    // Type custom note on card 1 before dismissing card 2
    const card1El = container.querySelector('.ask-dialog[data-tool-use-id="tu-card-1"]')!;
    fireEvent.input(card1El.querySelector('input.ask-custom-input') as HTMLInputElement, {
      target: { value: 'card-1-kept' },
    });

    // Clicking empty overlay or deck track must NOT dismiss any card
    fireEvent.click(container.querySelector('.ask-dialog-overlay')!);
    fireEvent.click(container.querySelector('.ask-deck-track')!);
    expect(dismiss1).not.toHaveBeenCalled();
    expect(dismiss2).not.toHaveBeenCalled();

    // Explicit Cancel button on card 2 dismisses ONLY card 2
    const card2El = container.querySelector('.ask-dialog[data-tool-use-id="tu-card-2"]')!;
    fireEvent.click(card2El.querySelector('button.ask-btn-cancel') as HTMLButtonElement);
    expect(dismiss2).toHaveBeenCalledTimes(1);
    expect(dismiss1).not.toHaveBeenCalled();

    // Rerender with card 2 removed -> cleanly falls back to 1-card mode without out-of-bounds slide, preserving card 1 input
    rerender(<AskQuestionDialogDeck items={[item1]} />);
    expect(container.querySelector('.ask-dialog-deck')).toBeNull();
    expect(container.querySelectorAll('.ask-dialog').length).toBe(1);
    const keptInput = container.querySelector('.ask-dialog[data-tool-use-id="tu-card-1"] input.ask-custom-input') as HTMLInputElement;
    expect(keptInput.value).toBe('card-1-kept');

    fireEvent.click(container.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(submit1).toHaveBeenCalledWith('[Auth] card-1-kept');
  });

  it('isolates radio groups across cards sharing toolUseId and preserves active card selection when background cards join or leave', () => {
    const mk = (sessionName: string, toolUseId: string, header: string): AskQuestionDeckItem => ({
      pending: {
        sessionName,
        toolUseId,
        waitMs: 60_000,
        questions: [{
          header,
          question: `Question for ${sessionName}`,
          options: [{ label: 'Opt 1' }, { label: 'Opt 2' }],
        }],
      },
      sourceLabel: sessionName,
      onSubmit: vi.fn(),
      onDismiss: vi.fn(),
    });

    const cardA = mk('deck_alpha_brain', 'dup-id', 'Alpha');
    const cardB = mk('deck_beta_brain', 'dup-id', 'Beta');
    const cardC = mk('deck_gamma_brain', 'dup-id', 'Gamma');

    const { container, rerender } = render(<AskQuestionDialogDeck items={[cardA, cardB]} />);
    expect(container.querySelector('.ask-deck-pager .ask-pager-counter')?.textContent).toBe('1 / 2');

    // Select radio in cardA AND cardB -> must not uncheck each other despite identical toolUseId
    const dialogs = container.querySelectorAll('.ask-dialog');
    const cardARadio = dialogs[0]!.querySelector('input[type="radio"]') as HTMLInputElement;
    const cardBRadio = dialogs[1]!.querySelector('input[type="radio"]') as HTMLInputElement;
    fireEvent.click(cardARadio);
    fireEvent.click(cardBRadio);
    expect(cardARadio.checked).toBe(true);
    expect(cardBRadio.checked).toBe(true);

    // Move pager to card B ('2 / 2')
    const nextBtn = container.querySelector('.ask-deck-pager .ask-pager-btn.is-next') as HTMLButtonElement;
    fireEvent.click(nextBtn);
    expect(container.querySelector('.ask-deck-pager .ask-pager-counter')?.textContent).toBe('2 / 2');

    // Card C arrives in background while user is viewing card B -> counter stays on B ('2 / 3'), both Prev & Next enabled
    rerender(<AskQuestionDialogDeck items={[cardA, cardB, cardC]} />);
    const prevBtnAfter = container.querySelector('.ask-deck-pager .ask-pager-btn.is-prev') as HTMLButtonElement;
    const nextBtnAfter = container.querySelector('.ask-deck-pager .ask-pager-btn.is-next') as HTMLButtonElement;
    expect(container.querySelector('.ask-deck-pager .ask-pager-counter')?.textContent).toBe('2 / 3');
    expect(container.querySelector('.ask-deck-track')?.getAttribute('data-active-index')).toBe('1');
    expect(prevBtnAfter.disabled).toBe(false);
    expect(nextBtnAfter.disabled).toBe(false);

    // Card A disappears in background -> active card shifts cleanly to B at index 0 ('1 / 2')
    rerender(<AskQuestionDialogDeck items={[cardB, cardC]} />);
    expect(container.querySelector('.ask-deck-pager .ask-pager-counter')?.textContent).toBe('1 / 2');
    expect(container.querySelector('.ask-deck-track')?.getAttribute('data-active-index')).toBe('0');
  });

  it('keys concurrent empty-toolUseId cards by eventId without radio-name or React-key collision', () => {
    const mkEmpty = (eventId: string, header: string): AskQuestionDeckItem => ({
      pending: {
        sessionName: 'deck_beta_brain',
        toolUseId: '',
        eventId,
        waitMs: 60_000,
        questions: [{
          header,
          question: `Question ${header}`,
          options: [{ label: 'Yes' }, { label: 'No' }],
        }],
      },
      sourceLabel: 'Beta',
      onSubmit: vi.fn(),
      onDismiss: vi.fn(),
    });

    const first = mkEmpty('evt-e1', 'E1');
    const second = mkEmpty('evt-e2', 'E2');
    const { container } = render(<AskQuestionDialogDeck items={[first, second]} />);
    const dialogs = container.querySelectorAll('.ask-dialog');
    expect(dialogs.length).toBe(2);
    expect(dialogs[0]!.getAttribute('data-card-key')).toBe('deck_beta_brain\0event:evt-e1');
    expect(dialogs[1]!.getAttribute('data-card-key')).toBe('deck_beta_brain\0event:evt-e2');

    const r1 = dialogs[0]!.querySelector('input[type="radio"]') as HTMLInputElement;
    const r2 = dialogs[1]!.querySelector('input[type="radio"]') as HTMLInputElement;
    expect(r1.name).not.toBe(r2.name);
    fireEvent.click(r1);
    fireEvent.click(r2);
    expect(r1.checked).toBe(true);
    expect(r2.checked).toBe(true);
  });

  it('never closes single-card AskQuestionDialog on backdrop click or Escape, only on explicit Cancel', () => {
    const onDismiss = vi.fn();
    const { container } = render(
      <AskQuestionDialog pending={makePending()} onDismiss={onDismiss} onSubmit={vi.fn()} />,
    );

    const overlay = container.querySelector('.ask-dialog-overlay') as HTMLElement;
    const track = container.querySelector('.ask-deck-single-track') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(track).not.toBeNull();

    fireEvent.click(overlay);
    fireEvent.click(track);
    fireEvent.keyDown(overlay, { key: 'Escape' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.click(container.querySelector('button.ask-btn-cancel') as HTMLButtonElement);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
