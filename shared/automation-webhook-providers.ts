/**
 * Pluggable provider registry for Inbound Automation Webhook Triggers.
 *
 * Centralizes provider IDs, header names, event constants, catalog metadata,
 * and normalized event extractors for all supported providers without bloating
 * `shared/automation-webhooks.ts`.
 */

export const AUTOMATION_WEBHOOK_API_PATH = '/api/automation-webhooks' as const;
export const AUTOMATION_WEBHOOK_SOURCE = 'automation_webhook' as const;
export const AUTOMATION_WEBHOOK_TRIGGER_TAG = 'imcodes-webhook-trigger' as const;

export const AUTOMATION_WEBHOOK_PROVIDERS = {
  GITHUB: 'github',
  GENERIC: 'generic',
  GITLAB: 'gitlab',
  GITEE: 'gitee',
  JIRA: 'jira',
  SENTRY: 'sentry',
  FEISHU_BITABLE: 'feishu_bitable',
} as const;

export type AutomationWebhookProvider =
  (typeof AUTOMATION_WEBHOOK_PROVIDERS)[keyof typeof AUTOMATION_WEBHOOK_PROVIDERS];

export interface AutomationWebhookFilters {
  events?: string[];
  branches?: string[];
  conclusions?: string[];
  actions?: string[];
  labels?: string[];
}

export interface AutomationWebhookEventData {
  event: string;
  action?: string;
  conclusion?: string;
  repository?: string;
  branch?: string;
  commitSha?: string;
  workflowName?: string;
  runUrl?: string;
  issueOrPrNumber?: number;
  title?: string;
  author?: string;
  labels?: string[];
  summary?: string;
  excerpt?: string;
}

export interface AutomationWebhookDto {
  id: string;
  serverId: string;
  sessionName: string;
  name: string;
  provider: AutomationWebhookProvider;
  filters: AutomationWebhookFilters;
  promptTemplate: string;
  enabled: boolean;
  webhookPath: string;
  triggerCount: number;
  lastTriggeredAt: number | null;
  lastStatus: string | null;
  lastDeliveryId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateAutomationWebhookResponse {
  trigger: AutomationWebhookDto;
  secret: string;
  webhookPath: string;
}

export interface RotateAutomationWebhookSecretResponse {
  id: string;
  secret: string;
  updatedAt: number;
}

export const AUTOMATION_WEBHOOK_PROVIDER_VALUES = [
  AUTOMATION_WEBHOOK_PROVIDERS.GITHUB,
  AUTOMATION_WEBHOOK_PROVIDERS.GENERIC,
  AUTOMATION_WEBHOOK_PROVIDERS.GITLAB,
  AUTOMATION_WEBHOOK_PROVIDERS.GITEE,
  AUTOMATION_WEBHOOK_PROVIDERS.JIRA,
  AUTOMATION_WEBHOOK_PROVIDERS.SENTRY,
  AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE,
] as const;

export const AUTOMATION_WEBHOOK_REPLAY_WINDOW_MS = 5 * 60_000;
export const AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS = 300;
export const AUTOMATION_WEBHOOK_MAX_CHALLENGE_CHARS = 512;
export const AUTOMATION_WEBHOOK_SIGNATURE_PREFIX = 'sha256=' as const;

export const AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS = 4000;
export const AUTOMATION_WEBHOOK_MAX_FILTER_ITEM_CHARS = 120;
export const AUTOMATION_WEBHOOK_SKIP_INLINE_ROUTING_FIELD = 'skipInlineRouting' as const;
/** Safe UTF-8 budget below PG_CLUSTER_PUBSUB_MAX_PAYLOAD_BYTES (7900 bytes). */
export const AUTOMATION_WEBHOOK_CLUSTER_MAX_ENVELOPE_BYTES = 7600;
export const AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN = /^deck_[a-zA-Z0-9._-]+$/;

export const AUTOMATION_WEBHOOK_HEADERS = {
  GITHUB_SIGNATURE_256: 'x-hub-signature-256',
  GITHUB_EVENT: 'x-github-event',
  GITHUB_DELIVERY: 'x-github-delivery',
  IMCODES_SIGNATURE_256: 'x-imcodes-signature-256',
  IMCODES_EVENT: 'x-imcodes-event',
  IMCODES_DELIVERY: 'x-imcodes-delivery',
  GITLAB_TOKEN: 'x-gitlab-token',
  GITLAB_EVENT: 'x-gitlab-event',
  GITLAB_EVENT_UUID: 'x-gitlab-event-uuid',
  GITEE_TOKEN: 'x-gitee-token',
  GITEE_EVENT: 'x-gitee-event',
  GITEE_TIMESTAMP: 'x-gitee-timestamp',
  GITEE_EVENT_UUID: 'x-gitee-event-uuid',
  JIRA_SIGNATURE: 'x-hub-signature',
  ATLASSIAN_WEBHOOK_ID: 'x-atlassian-webhook-identifier',
  SENTRY_SIGNATURE: 'sentry-hook-signature',
  SENTRY_RESOURCE: 'sentry-hook-resource',
  SENTRY_REQUEST_ID: 'request-id',
  LARK_SIGNATURE: 'x-lark-request-signature',
  LARK_ALT_SIGNATURE: 'x-lark-signature',
  LARK_TIMESTAMP: 'x-lark-request-timestamp',
  LARK_NONCE: 'x-lark-request-nonce',
} as const;

export const AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES = {
  WORKFLOW_RUN: 'workflow_run',
  CHECK_SUITE: 'check_suite',
  PULL_REQUEST: 'pull_request',
  ISSUES: 'issues',
  PUSH: 'push',
  PING: 'ping',
} as const;

export const AUTOMATION_WEBHOOK_GITHUB_EVENTS = [
  AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.WORKFLOW_RUN,
  AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.CHECK_SUITE,
  AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.PULL_REQUEST,
  AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.ISSUES,
  AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.PUSH,
  AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.PING,
] as const;
export type AutomationWebhookGitHubEvent = (typeof AUTOMATION_WEBHOOK_GITHUB_EVENTS)[number];

export const AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES = {
  PIPELINE: 'Pipeline Hook',
  MERGE_REQUEST: 'Merge Request Hook',
  ISSUE: 'Issue Hook',
  PUSH: 'Push Hook',
  NOTE: 'Note Hook',
} as const;

export const AUTOMATION_WEBHOOK_GITEE_EVENT_NAMES = {
  PUSH: 'Push Hook',
  MERGE_REQUEST: 'Merge Request Hook',
  ISSUE: 'Issue Hook',
  NOTE: 'Note Hook',
} as const;

export const AUTOMATION_WEBHOOK_JIRA_EVENT_NAMES = {
  ISSUE_CREATED: 'jira:issue_created',
  ISSUE_UPDATED: 'jira:issue_updated',
  COMMENT_CREATED: 'comment_created',
} as const;

export const AUTOMATION_WEBHOOK_SENTRY_RESOURCES = {
  ISSUE: 'issue',
  EVENT_ALERT: 'event_alert',
  METRIC_ALERT: 'metric_alert',
  ERROR: 'error',
} as const;

export const AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES = {
  URL_VERIFICATION: 'url_verification',
  EVENT_CALLBACK: 'event_callback',
  BITABLE_RECORD_CHANGED: 'drive.file.bitable_record_changed_v1',
  APPROVAL_INSTANCE: 'approval_instance',
} as const;

export const AUTOMATION_WEBHOOK_AUTH_MODES = {
  GITHUB_HMAC_SHA256: 'github_hmac_sha256',
  HMAC_SHA256_OR_BEARER: 'hmac_sha256_or_bearer',
  GITLAB_TOKEN: 'gitlab_token',
  GITEE_TOKEN_OR_HMAC: 'gitee_token_or_hmac',
  JIRA_HMAC_OR_BEARER: 'jira_hmac_or_bearer',
  SENTRY_HMAC_HEX: 'sentry_hmac_hex',
  FEISHU_LARK_SHA256: 'feishu_lark_sha256',
} as const;
export type AutomationWebhookAuthMode =
  (typeof AUTOMATION_WEBHOOK_AUTH_MODES)[keyof typeof AUTOMATION_WEBHOOK_AUTH_MODES];

export const AUTOMATION_WEBHOOK_PROVIDER_CATEGORIES = {
  DEVTOOLS: 'devtools',
  ISSUE_TRACKING: 'issue_tracking',
  OBSERVABILITY: 'observability',
  OFFICE: 'office',
  GENERIC: 'generic',
} as const;
export type AutomationWebhookProviderCategory =
  (typeof AUTOMATION_WEBHOOK_PROVIDER_CATEGORIES)[keyof typeof AUTOMATION_WEBHOOK_PROVIDER_CATEGORIES];

export interface AutomationWebhookProviderCatalogEntry {
  id: AutomationWebhookProvider;
  labelKey: string;
  category: AutomationWebhookProviderCategory;
  authMode: AutomationWebhookAuthMode;
  defaultEvents: readonly string[];
  signatureHeader: string;
  eventHeader?: string;
  deliveryHeader?: string;
  supportsChallenge?: boolean;
  supportsReplayProtection?: boolean;
  supportsCustomSecret?: boolean;
  /** Byte length passed to `randomHex()` when generating a provider-compatible secret (default 32 bytes / 64 hex chars). */
  generatedSecretBytes?: number;
  /** Optional platform maximum character length for owner-supplied custom secrets. */
  maxSecretChars?: number;
}

export interface AutomationWebhookExtractContext {
  redactValue: (value: unknown) => unknown;
}

export interface AutomationWebhookProviderSpec extends AutomationWebhookProviderCatalogEntry {
  extractEvent: (
    eventName: string | undefined,
    payload: Record<string, unknown>,
    ctx: AutomationWebhookExtractContext,
  ) => AutomationWebhookEventData;
}

// ── Shared pure payload helpers ──────────────────────────────────────────────

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function asTrimmedString(value: unknown, maxLen = 512): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

export function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function normalizeBranchRef(branch: string | undefined): string | undefined {
  if (!branch) return undefined;
  const trimmed = branch.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('refs/heads/') ? trimmed.slice('refs/heads/'.length) : trimmed;
}

export function extractLabels(
  raw: unknown,
  options?: { includeTitle?: boolean },
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const includeTitle = options?.includeTitle ?? false;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const s = asTrimmedString(item, AUTOMATION_WEBHOOK_MAX_FILTER_ITEM_CHARS);
      if (s) out.push(s);
    } else {
      const obj = asRecord(item);
      const rawLabel = includeTitle ? (obj?.name ?? obj?.title) : obj?.name;
      const name = asTrimmedString(rawLabel, AUTOMATION_WEBHOOK_MAX_FILTER_ITEM_CHARS);
      if (name) out.push(name);
    }
    if (out.length >= 50) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Truncate text so the returned string length is ALWAYS `<= maxChars`
 * (including the truncation suffix itself).
 */
export function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let removed = text.length - maxChars;
  for (let i = 0; i < 4; i++) {
    const suffix = `\n...[truncated ${removed} chars]`;
    if (suffix.length >= maxChars) {
      return text.slice(0, maxChars);
    }
    const keep = maxChars - suffix.length;
    const nextRemoved = text.length - keep;
    if (nextRemoved === removed) {
      return `${text.slice(0, keep)}${suffix}`;
    }
    removed = nextRemoved;
  }
  const suffix = `\n...[truncated ${removed} chars]`;
  return suffix.length >= maxChars
    ? text.slice(0, maxChars)
    : `${text.slice(0, maxChars - suffix.length)}${suffix}`;
}

function safeRedactedJsonExcerpt(payload: unknown, ctx: AutomationWebhookExtractContext): string | undefined {
  try {
    const serialized = JSON.stringify(ctx.redactValue(payload), null, 2);
    if (!serialized) return undefined;
    return truncateText(serialized, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS);
  } catch {
    return undefined;
  }
}

function formatCommitList(rawCommits: unknown): string | undefined {
  if (!Array.isArray(rawCommits) || rawCommits.length === 0) return undefined;
  const text = rawCommits
    .slice(0, 10)
    .map((c) => {
      const obj = asRecord(c);
      const id = asTrimmedString(obj?.id, 12) ?? '';
      const msg = (asTrimmedString(obj?.message, 200) ?? '').split('\n')[0] ?? '';
      return id ? `- ${id}: ${msg}` : `- ${msg}`;
    })
    .join('\n');
  return text ? truncateText(text, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS) : undefined;
}

function firstLine(value: unknown, maxLen = 300): string | undefined {
  const s = asTrimmedString(value, maxLen * 2);
  if (!s) return undefined;
  const line = s.split('\n')[0]?.trim();
  if (!line) return undefined;
  return line.length > maxLen ? line.slice(0, maxLen) : line;
}

function joinParts(parts: Array<string | undefined>, maxLen = 1000): string | undefined {
  const filtered = parts.filter((p): p is string => Boolean(p && p.trim()));
  if (filtered.length === 0) return undefined;
  return truncateText(filtered.join(' | '), maxLen);
}

// ── Provider extractors ──────────────────────────────────────────────────────

function extractGitHubEvent(
  eventName: string | undefined,
  payload: Record<string, unknown>,
  ctx: AutomationWebhookExtractContext,
): AutomationWebhookEventData {
  const event = asTrimmedString(eventName, 64) ?? 'unknown';
  const action = asTrimmedString(payload.action, 64);
  const repoObj = asRecord(payload.repository);
  const repository = asTrimmedString(repoObj?.full_name ?? repoObj?.name, 200);
  const senderObj = asRecord(payload.sender);
  const senderLogin = asTrimmedString(senderObj?.login, 100);

  if (event === AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.WORKFLOW_RUN) {
    const run = asRecord(payload.workflow_run);
    const actor = asRecord(run?.actor);
    return {
      event,
      action,
      conclusion: asTrimmedString(run?.conclusion, 64),
      repository,
      branch: normalizeBranchRef(asTrimmedString(run?.head_branch, 200)),
      commitSha: asTrimmedString(run?.head_sha, 64),
      workflowName: asTrimmedString(run?.name, 200),
      runUrl: asTrimmedString(run?.html_url, 500),
      title: asTrimmedString(run?.display_title ?? run?.name, 300),
      author: asTrimmedString(actor?.login, 100) ?? senderLogin,
      excerpt: asTrimmedString(asRecord(run?.head_commit)?.message, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.CHECK_SUITE) {
    const suite = asRecord(payload.check_suite);
    return {
      event,
      action,
      conclusion: asTrimmedString(suite?.conclusion, 64),
      repository,
      branch: normalizeBranchRef(asTrimmedString(suite?.head_branch, 200)),
      commitSha: asTrimmedString(suite?.head_sha, 64),
      workflowName: asTrimmedString(asRecord(suite?.app)?.name, 200),
      runUrl: asTrimmedString(suite?.url, 500),
      author: senderLogin,
      excerpt: asTrimmedString(asRecord(suite?.head_commit)?.message, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.PULL_REQUEST) {
    const pr = asRecord(payload.pull_request);
    const head = asRecord(pr?.head);
    const base = asRecord(pr?.base);
    const user = asRecord(pr?.user);
    const number = asFiniteNumber(payload.number) ?? asFiniteNumber(pr?.number);
    return {
      event,
      action,
      repository,
      branch: normalizeBranchRef(asTrimmedString(base?.ref ?? head?.ref, 200)),
      commitSha: asTrimmedString(head?.sha, 64),
      runUrl: asTrimmedString(pr?.html_url, 500),
      issueOrPrNumber: number,
      title: asTrimmedString(pr?.title, 300),
      author: asTrimmedString(user?.login, 100) ?? senderLogin,
      labels: extractLabels(pr?.labels),
      excerpt: asTrimmedString(pr?.body, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.ISSUES) {
    const issue = asRecord(payload.issue);
    const user = asRecord(issue?.user);
    return {
      event,
      action,
      repository,
      runUrl: asTrimmedString(issue?.html_url, 500),
      issueOrPrNumber: asFiniteNumber(issue?.number),
      title: asTrimmedString(issue?.title, 300),
      author: asTrimmedString(user?.login, 100) ?? senderLogin,
      labels: extractLabels(issue?.labels),
      excerpt: asTrimmedString(issue?.body, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITHUB_EVENT_NAMES.PUSH) {
    const headCommit = asRecord(payload.head_commit);
    return {
      event,
      repository,
      branch: normalizeBranchRef(asTrimmedString(payload.ref, 200)),
      commitSha: asTrimmedString(payload.after ?? headCommit?.id, 64),
      runUrl: asTrimmedString(payload.compare ?? headCommit?.url, 500),
      title: asTrimmedString(headCommit?.message, 300)?.split('\n')[0],
      author: asTrimmedString(asRecord(payload.pusher)?.name, 100) ?? senderLogin,
      excerpt: formatCommitList(payload.commits)
        ?? asTrimmedString(headCommit?.message, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  return {
    event,
    action,
    repository,
    author: senderLogin,
    excerpt: safeRedactedJsonExcerpt(payload, ctx),
  };
}

function extractGenericEvent(
  eventName: string | undefined,
  payload: Record<string, unknown>,
  ctx: AutomationWebhookExtractContext,
): AutomationWebhookEventData {
  return {
    event: asTrimmedString(eventName ?? payload.event ?? payload.type, 100) ?? 'webhook',
    action: asTrimmedString(payload.action, 64),
    conclusion: asTrimmedString(payload.conclusion ?? payload.status, 64),
    repository: asTrimmedString(payload.repository ?? payload.repo, 200),
    branch: normalizeBranchRef(asTrimmedString(payload.branch ?? payload.ref, 200)),
    commitSha: asTrimmedString(payload.commitSha ?? payload.sha, 64),
    runUrl: asTrimmedString(payload.url ?? payload.runUrl, 500),
    title: asTrimmedString(payload.title, 300),
    author: asTrimmedString(payload.author ?? payload.sender, 100),
    labels: extractLabels(payload.labels),
    summary: asTrimmedString(payload.summary ?? payload.message, 1000),
    excerpt: safeRedactedJsonExcerpt(payload, ctx),
  };
}

function extractGitLabEvent(
  eventName: string | undefined,
  payload: Record<string, unknown>,
  ctx: AutomationWebhookExtractContext,
): AutomationWebhookEventData {
  const event = asTrimmedString(eventName ?? payload.event_type ?? payload.object_kind, 100) ?? 'gitlab_event';
  const obj = asRecord(payload.object_attributes);
  const project = asRecord(payload.project);
  const user = asRecord(payload.user);
  const repository = asTrimmedString(
    project?.path_with_namespace ?? project?.name ?? asRecord(obj?.target)?.path_with_namespace,
    200,
  );
  const author = asTrimmedString(user?.username ?? user?.name ?? payload.user_username ?? payload.user_name, 100);
  const labels = extractLabels(payload.labels ?? obj?.labels, { includeTitle: true });

  if (event === AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES.PIPELINE || payload.object_kind === 'pipeline') {
    const commit = asRecord(payload.commit);
    const id = asFiniteNumber(obj?.id);
    const status = asTrimmedString(obj?.status, 64);
    const webUrl = asTrimmedString(project?.web_url, 300);
    const derivedUrl = webUrl && id !== undefined ? `${webUrl}/-/pipelines/${id}` : undefined;
    return {
      event,
      action: asTrimmedString(obj?.action ?? status, 64),
      conclusion: status,
      repository,
      branch: normalizeBranchRef(asTrimmedString(obj?.ref, 200)),
      commitSha: asTrimmedString(obj?.sha ?? payload.checkout_sha ?? commit?.id, 64),
      workflowName: asTrimmedString(obj?.name ?? obj?.source, 200),
      issueOrPrNumber: id,
      runUrl: asTrimmedString(obj?.url, 500) ?? derivedUrl,
      title: firstLine(commit?.title ?? commit?.message, 300)
        ?? (id !== undefined ? `Pipeline #${id}${status ? ` (${status})` : ''}` : undefined),
      author,
      labels,
      excerpt: asTrimmedString(commit?.message, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES.MERGE_REQUEST || payload.object_kind === 'merge_request') {
    const lastCommit = asRecord(obj?.last_commit);
    return {
      event,
      action: asTrimmedString(obj?.action, 64),
      conclusion: asTrimmedString(obj?.state, 64),
      repository,
      branch: normalizeBranchRef(asTrimmedString(obj?.target_branch ?? obj?.source_branch, 200)),
      commitSha: asTrimmedString(lastCommit?.id, 64),
      issueOrPrNumber: asFiniteNumber(obj?.iid) ?? asFiniteNumber(obj?.id),
      runUrl: asTrimmedString(obj?.url, 500),
      title: asTrimmedString(obj?.title, 300),
      author,
      labels,
      excerpt: asTrimmedString(obj?.description, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES.ISSUE || payload.object_kind === 'issue') {
    return {
      event,
      action: asTrimmedString(obj?.action, 64),
      conclusion: asTrimmedString(obj?.state, 64),
      repository,
      issueOrPrNumber: asFiniteNumber(obj?.iid) ?? asFiniteNumber(obj?.id),
      runUrl: asTrimmedString(obj?.url, 500),
      title: asTrimmedString(obj?.title, 300),
      author,
      labels,
      excerpt: asTrimmedString(obj?.description, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES.PUSH || payload.object_kind === 'push') {
    const commits = Array.isArray(payload.commits) ? payload.commits : [];
    const lastCommit = asRecord(commits[commits.length - 1] ?? commits[0]);
    return {
      event,
      repository,
      branch: normalizeBranchRef(asTrimmedString(payload.ref, 200)),
      commitSha: asTrimmedString(payload.after ?? payload.checkout_sha, 64),
      runUrl: asTrimmedString(project?.web_url, 500),
      title: firstLine(lastCommit?.title ?? lastCommit?.message, 300),
      author,
      excerpt: formatCommitList(payload.commits),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES.NOTE || payload.object_kind === 'note') {
    const mr = asRecord(payload.merge_request);
    const issue = asRecord(payload.issue);
    const noteableType = asTrimmedString(obj?.noteable_type, 64);
    return {
      event,
      action: asTrimmedString(obj?.action ?? noteableType, 64),
      repository,
      branch: normalizeBranchRef(asTrimmedString(mr?.target_branch, 200)),
      issueOrPrNumber: asFiniteNumber(mr?.iid) ?? asFiniteNumber(issue?.iid),
      runUrl: asTrimmedString(obj?.url, 500),
      title: asTrimmedString(mr?.title ?? issue?.title, 300)
        ?? (noteableType ? `Note on ${noteableType}` : undefined),
      author,
      labels,
      excerpt: asTrimmedString(obj?.note, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  return {
    event,
    action: asTrimmedString(obj?.action ?? payload.action, 64),
    repository,
    author,
    labels,
    excerpt: safeRedactedJsonExcerpt(payload, ctx),
  };
}

function extractGiteeEvent(
  eventName: string | undefined,
  payload: Record<string, unknown>,
  ctx: AutomationWebhookExtractContext,
): AutomationWebhookEventData {
  const event = asTrimmedString(eventName ?? payload.hook_name, 100) ?? 'gitee_event';
  const repoObj = asRecord(payload.repository) ?? asRecord(payload.project);
  const sender = asRecord(payload.sender) ?? asRecord(payload.pusher);
  const repository = asTrimmedString(
    repoObj?.full_name ?? repoObj?.path_with_namespace ?? repoObj?.name,
    200,
  );
  const senderName = asTrimmedString(sender?.login ?? sender?.username ?? sender?.name, 100);

  if (event === AUTOMATION_WEBHOOK_GITEE_EVENT_NAMES.PUSH || payload.hook_name === 'push_hooks') {
    const headCommit = asRecord(payload.head_commit);
    return {
      event,
      repository,
      branch: normalizeBranchRef(asTrimmedString(payload.ref, 200)),
      commitSha: asTrimmedString(payload.after ?? headCommit?.id, 64),
      runUrl: asTrimmedString(payload.compare ?? headCommit?.url ?? repoObj?.html_url, 500),
      title: firstLine(headCommit?.message, 300),
      author: senderName,
      excerpt: formatCommitList(payload.commits)
        ?? asTrimmedString(headCommit?.message, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITEE_EVENT_NAMES.MERGE_REQUEST || payload.hook_name === 'merge_request_hooks') {
    const pr = asRecord(payload.pull_request) ?? asRecord(payload.object_attributes);
    const base = asRecord(pr?.base) ?? asRecord(pr?.target);
    const head = asRecord(pr?.head) ?? asRecord(pr?.source);
    const user = asRecord(pr?.user);
    return {
      event,
      action: asTrimmedString(payload.action ?? pr?.action, 64),
      conclusion: asTrimmedString(pr?.state ?? payload.state, 64),
      repository,
      branch: normalizeBranchRef(asTrimmedString(base?.ref ?? pr?.target_branch ?? head?.ref, 200)),
      commitSha: asTrimmedString(head?.sha ?? pr?.merge_commit_sha, 64),
      issueOrPrNumber: asFiniteNumber(payload.number) ?? asFiniteNumber(payload.iid) ?? asFiniteNumber(pr?.number) ?? asFiniteNumber(pr?.iid),
      runUrl: asTrimmedString(pr?.html_url ?? pr?.url, 500),
      title: asTrimmedString(pr?.title ?? payload.title, 300),
      author: asTrimmedString(user?.login ?? user?.name, 100) ?? senderName,
      labels: extractLabels(pr?.labels ?? payload.labels),
      excerpt: asTrimmedString(pr?.body ?? pr?.description, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITEE_EVENT_NAMES.ISSUE || payload.hook_name === 'issue_hooks') {
    const issue = asRecord(payload.issue) ?? asRecord(payload.object_attributes);
    const user = asRecord(issue?.user);
    return {
      event,
      action: asTrimmedString(payload.action ?? issue?.action, 64),
      conclusion: asTrimmedString(issue?.state ?? payload.state, 64),
      repository,
      issueOrPrNumber: asFiniteNumber(issue?.number) ?? asFiniteNumber(issue?.iid),
      runUrl: asTrimmedString(issue?.html_url ?? issue?.url, 500),
      title: asTrimmedString(issue?.title ?? payload.title, 300),
      author: asTrimmedString(user?.login ?? user?.name, 100) ?? senderName,
      labels: extractLabels(issue?.labels ?? payload.labels),
      excerpt: asTrimmedString(issue?.body ?? issue?.description, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  if (event === AUTOMATION_WEBHOOK_GITEE_EVENT_NAMES.NOTE || payload.hook_name === 'note_hooks') {
    const comment = asRecord(payload.comment) ?? asRecord(payload.object_attributes);
    const issue = asRecord(payload.issue);
    const pr = asRecord(payload.pull_request);
    const user = asRecord(comment?.user);
    return {
      event,
      action: asTrimmedString(payload.action ?? payload.noteable_type, 64),
      repository,
      issueOrPrNumber: asFiniteNumber(pr?.number) ?? asFiniteNumber(issue?.number),
      runUrl: asTrimmedString(comment?.html_url ?? comment?.url, 500),
      title: asTrimmedString(pr?.title ?? issue?.title, 300),
      author: asTrimmedString(user?.login ?? user?.name, 100) ?? senderName,
      excerpt: asTrimmedString(comment?.body ?? comment?.note, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS),
    };
  }

  return {
    event,
    action: asTrimmedString(payload.action, 64),
    repository,
    author: senderName,
    excerpt: safeRedactedJsonExcerpt(payload, ctx),
  };
}

function extractJiraEvent(
  eventName: string | undefined,
  payload: Record<string, unknown>,
  ctx: AutomationWebhookExtractContext,
): AutomationWebhookEventData {
  const event = asTrimmedString(payload.webhookEvent ?? eventName, 100) ?? 'jira_event';
  const issue = asRecord(payload.issue);
  const fields = asRecord(issue?.fields);
  const project = asRecord(fields?.project);
  const issueTypeObj = asRecord(fields?.issuetype);
  const statusObj = asRecord(fields?.status);
  const priorityObj = asRecord(fields?.priority);
  const assigneeObj = asRecord(fields?.assignee);
  const userObj = asRecord(payload.user);
  const commentObj = asRecord(payload.comment);
  const commentAuthor = asRecord(commentObj?.author);

  const issueKey = asTrimmedString(issue?.key, 64);
  const projectKey = asTrimmedString(project?.key ?? project?.name, 120);
  const issueType = asTrimmedString(issueTypeObj?.name, 64);
  const status = asTrimmedString(statusObj?.name, 64);
  const priority = asTrimmedString(priorityObj?.name, 64);
  const rawSummary = asTrimmedString(fields?.summary, 240);
  const assignee = asTrimmedString(assigneeObj?.displayName ?? assigneeObj?.name, 100);
  const actor = asTrimmedString(
    commentAuthor?.displayName ?? commentAuthor?.name ?? userObj?.displayName ?? userObj?.name,
    100,
  );
  const title = issueKey && rawSummary
    ? `[${issueKey}] ${rawSummary}`
    : (rawSummary ?? issueKey);

  const isComment = event === AUTOMATION_WEBHOOK_JIRA_EVENT_NAMES.COMMENT_CREATED;
  const excerptSource = isComment ? commentObj?.body : fields?.description;
  const excerpt = asTrimmedString(excerptSource, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS)
    ?? safeRedactedJsonExcerpt(payload, ctx);

  return {
    event,
    action: asTrimmedString(payload.issue_event_type_name ?? payload.action, 64),
    conclusion: status,
    repository: projectKey ?? issueKey,
    workflowName: issueType,
    runUrl: asTrimmedString(issue?.self ?? commentObj?.self, 500),
    title,
    author: assignee ?? actor,
    labels: extractLabels(fields?.labels),
    summary: joinParts([
      issueKey ? `key=${issueKey}` : undefined,
      issueType ? `issueType=${issueType}` : undefined,
      status ? `status=${status}` : undefined,
      priority ? `priority=${priority}` : undefined,
      assignee ? `assignee=${assignee}` : undefined,
      actor && actor !== assignee ? `author=${actor}` : undefined,
    ]),
    excerpt,
  };
}

function normalizeSentryProjectValue(raw: unknown): string | undefined {
  if (typeof raw === 'string') return asTrimmedString(raw, 200);
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const slugOrName = asTrimmedString(obj.slug ?? obj.name, 200);
  if (slugOrName) return slugOrName;
  const id = asFiniteNumber(obj.id);
  return id !== undefined ? String(id) : asTrimmedString(obj.id, 120);
}

function extractSentryProjects(candidates: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(value);
  };
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        add(normalizeSentryProjectValue(item));
        if (out.length >= 20) break;
      }
    } else {
      add(normalizeSentryProjectValue(candidate));
    }
    if (out.length > 0) break;
  }
  return out;
}

function extractSentryEvent(
  eventName: string | undefined,
  payload: Record<string, unknown>,
  ctx: AutomationWebhookExtractContext,
): AutomationWebhookEventData {
  const event = asTrimmedString(eventName ?? payload.resource, 100) ?? 'sentry_event';
  const action = asTrimmedString(payload.action, 64);
  const data = asRecord(payload.data);
  const issue = asRecord(data?.issue);
  const evt = asRecord(data?.event);
  const errorObj = asRecord(data?.error);
  const metricAlert = asRecord(data?.metric_alert);

  // Select the primary object matching `Sentry-Hook-Resource` before cross-resource fallbacks.
  let orderedResources: Array<Record<string, unknown> | undefined>;
  switch (event) {
    case AUTOMATION_WEBHOOK_SENTRY_RESOURCES.ERROR:
      orderedResources = [errorObj, evt, issue, metricAlert];
      break;
    case AUTOMATION_WEBHOOK_SENTRY_RESOURCES.EVENT_ALERT:
      orderedResources = [evt, issue, errorObj, metricAlert];
      break;
    case AUTOMATION_WEBHOOK_SENTRY_RESOURCES.METRIC_ALERT:
      orderedResources = [metricAlert, issue, evt, errorObj];
      break;
    case AUTOMATION_WEBHOOK_SENTRY_RESOURCES.ISSUE:
    default:
      orderedResources = [issue, errorObj, evt, metricAlert];
      break;
  }
  const primary = orderedResources.find((r) => r !== undefined);

  const projects = extractSentryProjects([
    primary?.projects,
    primary?.project,
    data?.projects,
    data?.project,
    errorObj?.project,
    evt?.project,
    issue?.project,
    metricAlert?.projects,
    metricAlert?.project,
    payload.projects,
    payload.project,
  ]);
  const project = projects.length > 0 ? projects[0] : undefined;
  const projectsLabel = projects.length > 1 ? truncateText(projects.join(', '), 200) : project;

  const pickString = (key: string, maxLen: number): string | undefined => {
    for (const res of orderedResources) {
      const val = asTrimmedString(res?.[key], maxLen);
      if (val) return val;
    }
    return undefined;
  };

  const level = pickString('level', 64) ?? asTrimmedString(data?.level, 64);
  const culprit = pickString('culprit', 240) ?? asTrimmedString(data?.culprit, 240);
  const shortId = asTrimmedString(issue?.shortId ?? primary?.shortId, 64);
  const triggeredRule = asTrimmedString(data?.triggered_rule, 200);
  const title = pickString('title', 300)
    ?? asTrimmedString(data?.description_title, 300)
    ?? pickString('message', 300);
  const actorObj = asRecord(payload.actor);
  const assignedObj = asRecord(issue?.assignedTo);
  const runUrl = pickString('web_url', 500)
    ?? pickString('permalink', 500)
    ?? asTrimmedString(data?.web_url ?? payload.url, 500);
  const status = asTrimmedString(
    issue?.status ?? data?.status ?? metricAlert?.status ?? primary?.status,
    64,
  );

  const primaryMetaValue = asTrimmedString(asRecord(primary?.metadata)?.value, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS);
  const excerptText = asTrimmedString(data?.description_text, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS)
    ?? primaryMetaValue
    ?? pickString('message', AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS)
    ?? asTrimmedString(asRecord(issue?.metadata)?.value, AUTOMATION_WEBHOOK_MAX_PAYLOAD_EXCERPT_CHARS)
    ?? safeRedactedJsonExcerpt(data ?? payload, ctx);

  return {
    event,
    action,
    conclusion: status ?? level,
    repository: project,
    workflowName: level,
    runUrl,
    title,
    author: asTrimmedString(actorObj?.name ?? assignedObj?.name ?? actorObj?.type, 100),
    labels: extractLabels(payload.labels),
    summary: joinParts([
      projectsLabel ? (projects.length > 1 ? `projects=${projectsLabel}` : `project=${projectsLabel}`) : undefined,
      shortId ? `shortId=${shortId}` : undefined,
      level ? `level=${level}` : undefined,
      culprit ? `culprit=${culprit}` : undefined,
      triggeredRule ? `rule=${triggeredRule}` : undefined,
      action ? `action=${action}` : undefined,
    ]),
    excerpt: excerptText,
  };
}

function extractFeishuBitableEvent(
  eventName: string | undefined,
  payload: Record<string, unknown>,
  ctx: AutomationWebhookExtractContext,
): AutomationWebhookEventData {
  const header = asRecord(payload.header);
  const evt = asRecord(payload.event);
  const actionList = Array.isArray(evt?.action_list) ? evt.action_list : [];
  const firstAction = asRecord(actionList[0]);
  const operatorObj = asRecord(evt?.operator_id ?? payload.operator_id);
  const topLevelType = asTrimmedString(payload.type, 100);

  // v2 uses `header.event_type`; v1 wraps inner `event.type` inside `type: "event_callback"`.
  const event = asTrimmedString(
    header?.event_type
    ?? eventName
    ?? payload.event_type
    ?? evt?.type
    ?? (topLevelType !== AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.EVENT_CALLBACK ? topLevelType : undefined),
    100,
  ) ?? AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.BITABLE_RECORD_CHANGED;

  const tableId = asTrimmedString(evt?.table_id ?? payload.table_id, 128);
  const recordId = asTrimmedString(
    evt?.record_id ?? payload.record_id ?? firstAction?.record_id ?? evt?.instance_code ?? payload.instance_code,
    128,
  );
  const action = asTrimmedString(
    evt?.action ?? payload.action ?? firstAction?.action ?? evt?.status ?? payload.status,
    64,
  );
  const operator = asTrimmedString(
    operatorObj?.open_id
    ?? operatorObj?.user_id
    ?? evt?.operator
    ?? payload.operator
    ?? evt?.user_id
    ?? payload.user_id,
    100,
  );
  const rawTitle = asTrimmedString(
    payload.title ?? evt?.title ?? evt?.approval_name ?? payload.approval_name,
    300,
  );
  const title = rawTitle ?? (tableId ? `${event} (${tableId})` : undefined);
  const rawSummary = asTrimmedString(payload.summary ?? evt?.summary ?? payload.message, 600);

  return {
    event,
    action,
    conclusion: asTrimmedString(evt?.status ?? payload.status ?? evt?.approval_status, 64),
    repository: tableId ?? asTrimmedString(evt?.file_token ?? evt?.app_token ?? evt?.approval_code, 200),
    runUrl: asTrimmedString(payload.url ?? evt?.url, 500),
    title,
    author: operator,
    labels: extractLabels(payload.labels),
    summary: joinParts([
      tableId ? `table_id=${tableId}` : undefined,
      recordId ? `record_id=${recordId}` : undefined,
      action ? `action=${action}` : undefined,
      operator ? `operator=${operator}` : undefined,
      rawSummary,
    ]),
    excerpt: safeRedactedJsonExcerpt(evt ?? payload, ctx),
  };
}

// ── Registry ─────────────────────────────────────────────────────────────────

export const AUTOMATION_WEBHOOK_PROVIDER_SPECS: Readonly<Record<AutomationWebhookProvider, AutomationWebhookProviderSpec>> = {
  [AUTOMATION_WEBHOOK_PROVIDERS.GITHUB]: {
    id: AUTOMATION_WEBHOOK_PROVIDERS.GITHUB,
    labelKey: 'automation_webhooks.providers.github',
    category: AUTOMATION_WEBHOOK_PROVIDER_CATEGORIES.DEVTOOLS,
    authMode: AUTOMATION_WEBHOOK_AUTH_MODES.GITHUB_HMAC_SHA256,
    defaultEvents: AUTOMATION_WEBHOOK_GITHUB_EVENTS,
    signatureHeader: AUTOMATION_WEBHOOK_HEADERS.GITHUB_SIGNATURE_256,
    eventHeader: AUTOMATION_WEBHOOK_HEADERS.GITHUB_EVENT,
    deliveryHeader: AUTOMATION_WEBHOOK_HEADERS.GITHUB_DELIVERY,
    supportsChallenge: false,
    supportsReplayProtection: false,
    extractEvent: extractGitHubEvent,
  },
  [AUTOMATION_WEBHOOK_PROVIDERS.GENERIC]: {
    id: AUTOMATION_WEBHOOK_PROVIDERS.GENERIC,
    labelKey: 'automation_webhooks.providers.generic',
    category: AUTOMATION_WEBHOOK_PROVIDER_CATEGORIES.GENERIC,
    authMode: AUTOMATION_WEBHOOK_AUTH_MODES.HMAC_SHA256_OR_BEARER,
    defaultEvents: [],
    signatureHeader: AUTOMATION_WEBHOOK_HEADERS.IMCODES_SIGNATURE_256,
    eventHeader: AUTOMATION_WEBHOOK_HEADERS.IMCODES_EVENT,
    deliveryHeader: AUTOMATION_WEBHOOK_HEADERS.IMCODES_DELIVERY,
    supportsChallenge: false,
    supportsReplayProtection: false,
    extractEvent: extractGenericEvent,
  },
  [AUTOMATION_WEBHOOK_PROVIDERS.GITLAB]: {
    id: AUTOMATION_WEBHOOK_PROVIDERS.GITLAB,
    labelKey: 'automation_webhooks.providers.gitlab',
    category: AUTOMATION_WEBHOOK_PROVIDER_CATEGORIES.DEVTOOLS,
    authMode: AUTOMATION_WEBHOOK_AUTH_MODES.GITLAB_TOKEN,
    defaultEvents: Object.values(AUTOMATION_WEBHOOK_GITLAB_EVENT_NAMES),
    signatureHeader: AUTOMATION_WEBHOOK_HEADERS.GITLAB_TOKEN,
    eventHeader: AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT,
    deliveryHeader: AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT_UUID,
    supportsChallenge: false,
    supportsReplayProtection: false,
    extractEvent: extractGitLabEvent,
  },
  [AUTOMATION_WEBHOOK_PROVIDERS.GITEE]: {
    id: AUTOMATION_WEBHOOK_PROVIDERS.GITEE,
    labelKey: 'automation_webhooks.providers.gitee',
    category: AUTOMATION_WEBHOOK_PROVIDER_CATEGORIES.DEVTOOLS,
    authMode: AUTOMATION_WEBHOOK_AUTH_MODES.GITEE_TOKEN_OR_HMAC,
    defaultEvents: Object.values(AUTOMATION_WEBHOOK_GITEE_EVENT_NAMES),
    signatureHeader: AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN,
    eventHeader: AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT,
    deliveryHeader: AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP,
    supportsChallenge: false,
    supportsReplayProtection: true,
    extractEvent: extractGiteeEvent,
  },
  [AUTOMATION_WEBHOOK_PROVIDERS.JIRA]: {
    id: AUTOMATION_WEBHOOK_PROVIDERS.JIRA,
    labelKey: 'automation_webhooks.providers.jira',
    category: AUTOMATION_WEBHOOK_PROVIDER_CATEGORIES.ISSUE_TRACKING,
    authMode: AUTOMATION_WEBHOOK_AUTH_MODES.JIRA_HMAC_OR_BEARER,
    defaultEvents: Object.values(AUTOMATION_WEBHOOK_JIRA_EVENT_NAMES),
    signatureHeader: AUTOMATION_WEBHOOK_HEADERS.JIRA_SIGNATURE,
    deliveryHeader: AUTOMATION_WEBHOOK_HEADERS.ATLASSIAN_WEBHOOK_ID,
    supportsChallenge: false,
    supportsReplayProtection: false,
    extractEvent: extractJiraEvent,
  },
  [AUTOMATION_WEBHOOK_PROVIDERS.SENTRY]: {
    id: AUTOMATION_WEBHOOK_PROVIDERS.SENTRY,
    labelKey: 'automation_webhooks.providers.sentry',
    category: AUTOMATION_WEBHOOK_PROVIDER_CATEGORIES.OBSERVABILITY,
    authMode: AUTOMATION_WEBHOOK_AUTH_MODES.SENTRY_HMAC_HEX,
    defaultEvents: Object.values(AUTOMATION_WEBHOOK_SENTRY_RESOURCES),
    signatureHeader: AUTOMATION_WEBHOOK_HEADERS.SENTRY_SIGNATURE,
    eventHeader: AUTOMATION_WEBHOOK_HEADERS.SENTRY_RESOURCE,
    deliveryHeader: AUTOMATION_WEBHOOK_HEADERS.SENTRY_REQUEST_ID,
    supportsChallenge: false,
    supportsReplayProtection: false,
    supportsCustomSecret: true,
    extractEvent: extractSentryEvent,
  },
  [AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE]: {
    id: AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE,
    labelKey: 'automation_webhooks.providers.feishu_bitable',
    category: AUTOMATION_WEBHOOK_PROVIDER_CATEGORIES.OFFICE,
    authMode: AUTOMATION_WEBHOOK_AUTH_MODES.FEISHU_LARK_SHA256,
    defaultEvents: [
      AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.BITABLE_RECORD_CHANGED,
      AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.APPROVAL_INSTANCE,
    ],
    signatureHeader: AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE,
    deliveryHeader: AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE,
    supportsChallenge: true,
    supportsReplayProtection: true,
    supportsCustomSecret: true,
    // Feishu app configuration caps both Encrypt Key and Verification Token at 1-32 characters.
    generatedSecretBytes: 16,
    maxSecretChars: 32,
    extractEvent: extractFeishuBitableEvent,
  },
};

export function getAutomationWebhookProviderSpec(
  provider: AutomationWebhookProvider,
): AutomationWebhookProviderSpec {
  return AUTOMATION_WEBHOOK_PROVIDER_SPECS[provider];
}

export function listAutomationWebhookProviderCatalog(): AutomationWebhookProviderCatalogEntry[] {
  return AUTOMATION_WEBHOOK_PROVIDER_VALUES.map((id) => {
    const { extractEvent: _extract, ...entry } = AUTOMATION_WEBHOOK_PROVIDER_SPECS[id];
    void _extract;
    return entry;
  });
}
