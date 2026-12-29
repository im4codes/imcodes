export const OPENSPEC_AUTO_DELIVER_PROTOCOL_NAMESPACE = 'openspec_auto_deliver' as const;

export const OPENSPEC_CHANGE_SLUG_MAX_BYTES = 128;

export interface OpenSpecTaskItem {
  line: number;
  checked: boolean;
  label: string;
}

export interface OpenSpecTaskStats {
  total: number;
  checked: number;
  unchecked: number;
  items: OpenSpecTaskItem[];
}

export type OpenSpecChangeSlugValidationResult =
  | { ok: true; value: string }
  | { ok: false; code: string; message: string };

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const WINDOWS_UNC_RE = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/;
// Reject all ASCII & Unicode whitespace (including NBSP U+00A0, LS/PS U+2028/2029),
// control/format/surrogate/private-use/unassigned code points (including NEL U+0085, ZWSP U+200B, bidi overrides),
// and characters that break path/shell/markdown references in the generated prompt.
const UNICODE_CONTROL_OR_WHITESPACE_RE = /[\s\p{Z}\p{C}]/u;
const INVALID_PROMPT_PATH_CHARS_RE = /[`"'<>:|?*]/;

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function validateOpenSpecChangeSlug(value: unknown): OpenSpecChangeSlugValidationResult {
  if (typeof value !== 'string') {
    return { ok: false, code: 'invalid_change_slug', message: 'Change name must be a string.' };
  }
  if (value.length === 0 || value.trim().length === 0) {
    return { ok: false, code: 'empty_change_slug', message: 'Change name cannot be empty.' };
  }
  if (value.trim() !== value || UNICODE_CONTROL_OR_WHITESPACE_RE.test(value)) {
    return { ok: false, code: 'change_slug_whitespace', message: 'Change name must not contain whitespace or control characters.' };
  }
  if (INVALID_PROMPT_PATH_CHARS_RE.test(value)) {
    return { ok: false, code: 'change_slug_invalid_chars', message: 'Change name contains characters invalid in prompt paths.' };
  }
  if (byteLength(value) > OPENSPEC_CHANGE_SLUG_MAX_BYTES) {
    return { ok: false, code: 'change_slug_too_large', message: 'Change name exceeds the byte limit.' };
  }
  if (value.includes('/') || value.includes('\\')) {
    return { ok: false, code: 'change_slug_separator', message: 'Change name must not contain path separators.' };
  }
  if (value === '.' || value === '..' || value.includes('..')) {
    return { ok: false, code: 'change_slug_traversal', message: 'Change name must not contain path traversal segments.' };
  }
  if (value.startsWith('~')) {
    return { ok: false, code: 'change_slug_home_expansion', message: 'Change name must not start with ~.' };
  }
  if (WINDOWS_DRIVE_RE.test(value) || WINDOWS_UNC_RE.test(value)) {
    return { ok: false, code: 'change_slug_absolute', message: 'Change name must not be an absolute path.' };
  }
  return { ok: true, value };
}

export function parseOpenSpecTasksMarkdown(markdown: string): OpenSpecTaskStats {
  const items: OpenSpecTaskItem[] = [];
  let inFence = false;
  let fenceMarker: string | null = null;
  const lines = markdown.split(/\r?\n/);
  lines.forEach((line, index) => {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      const marker = fenceMatch[1]?.[0] ?? '';
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = null;
      }
      return;
    }
    if (inFence) return;
    const taskMatch = line.match(/^\s*-\s+\[([ xX])\]\s+(.*)$/);
    if (!taskMatch) return;
    const checked = taskMatch[1] === 'x' || taskMatch[1] === 'X';
    items.push({
      line: index + 1,
      checked,
      label: (taskMatch[2] ?? '').trim(),
    });
  });
  const checked = items.filter((item) => item.checked).length;
  return {
    total: items.length,
    checked,
    unchecked: items.length - checked,
    items,
  };
}

export interface OpenSpecTaskDeliveryPromptInput {
  changeName: string;
  autoCommitPush: boolean;
  locale?: string;
}

export function buildOpenSpecTaskDeliveryPrompt(input: OpenSpecTaskDeliveryPromptInput): string {
  const slugResult = validateOpenSpecChangeSlug(input.changeName);
  if (!slugResult.ok) {
    throw new Error(`Invalid OpenSpec change name (${slugResult.code}): ${slugResult.message}`);
  }
  const changeName = slugResult.value;
  const changeDir = `openspec/changes/${changeName}/`;
  const isZh = typeof input.locale === 'string' && input.locale.toLowerCase().startsWith('zh');

  if (isZh) {
    const gitLine = input.autoCommitPush
      ? '- 最终验收通过且全部合入后，按仓库规范自动提交并推送（切勿暂存 `openspec/` 或 `docs/`）。'
      : '- 未启用自动提交推送：完成最终验收后保留本地结果，不要自动推送远端分支。';
    return [
      `请通过当前任务系统自动交付 OpenSpec 变更 \`${changeName}\`（目录：\`${changeDir}\`）。`,
      '严格按以下闭环执行：',
      `1. 读取 \`${changeDir}\` 下的 \`proposal.md\`、\`design.md\`、\`tasks.md\` 和 \`specs/\`。`,
      '2. 使用 `pair_create` 将变更拆解为最小、可独立执行与审计的任务（文件互不重叠时并行创建隔离 worktree；仅在存在真实前置依赖时使用 `dependsOn`；沿用已配置的执行池与自动审计）。',
      '3. 使用 `cron_create_self` 创建一个保活监督定时任务（`completionPolicy="until_complete"`，周期 `>= 20m`，按任务数量与复杂度适当拉长，如 `*/20 * * * *`、`*/30 * * * *`；`name` 必须简短可读并使用用户当前界面语言），仅用于防止停滞、跟踪与检查各任务推进。',
      '4. 持续跟踪、检查每个任务进展，处理卡顿、REWORK 与合入（所有进度、启停与审计统一在任务台管理）。',
      `5. 全部任务完成后，对照 \`${changeDir}tasks.md\` 与验收标准完成最终结果核对与验证。`,
      '6. 关闭所有已完成的任务对（`pair_close` `action="done"`），并取消监督定时任务（`cron_cancel_self`）。',
      gitLine,
    ].join('\n');
  }

  const gitLine = input.autoCommitPush
    ? '- After final verification and integration pass, commit and push per repo conventions (never stage `openspec/` or `docs/`).'
    : '- Auto commit/push is disabled: keep verified results local and do not push any branch automatically.';

  return [
    `Deliver OpenSpec change \`${changeName}\` (\`${changeDir}\`) through the task system.`,
    'Execute the full loop end-to-end:',
    `1. Read \`proposal.md\`, \`design.md\`, \`tasks.md\`, and \`specs/\` under \`${changeDir}\`.`,
    '2. Decompose into minimal independent or dependency-linked tasks using `pair_create` (parallel isolated worktrees for disjoint work; use `dependsOn` only for genuine prerequisites; reuse the configured execution pool and automatic auditing).',
    '3. Create one keepalive supervision cron via `cron_create_self` (`completionPolicy="until_complete"`, interval `>= 20m` scaled to task count/complexity, e.g. `*/20 * * * *` or `*/30 * * * *`; give it a short, human-readable `name` in the user\'s UI language) to track progress and check every task.',
    '4. Track, inspect, and drive every task through stalls, REWORK, and integration (all status, pause/resume, and audit visibility live in the Task Console).',
    `5. Verify the final integrated result against \`${changeDir}tasks.md\` and all acceptance criteria.`,
    '6. Close every completed pair (`pair_close` with `action="done"`) and cancel the supervision cron (`cron_cancel_self`).',
    gitLine,
  ].join('\n');
}
