import { isCodexAsyncQuestionId } from './codex-user-input.js';
import {
  normalizeAskQuestionAdvisoryCouncilSummary,
  type AskQuestionAdvisoryCouncilSummary,
} from './advisory-council.js';

export type { AskQuestionAdvisoryCouncilSummary };
export { normalizeAskQuestionAdvisoryCouncilSummary };

export const ASK_QUESTION_TOOL_NAMES = ['AskUserQuestion', 'ask_question'] as const;

const ASK_QUESTION_ALIAS_NAMES = new Set([
  'ask_question',
  'ask_user',
  'ask_user_question',
  'request_user_input',
]);
const ALL_ASK_QUESTION_TARGETS = ['AskUserQuestion', ...ASK_QUESTION_ALIAS_NAMES] as const;

export type AskQuestionToolName = (typeof ASK_QUESTION_TOOL_NAMES)[number];

export interface AskOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface AskQuestionItem {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options?: AskOption[];
}

const RECOMMENDED_OPTION_TOKEN_SOURCE =
  '(?:\\(\\s*recommended\\s*\\)|\\[\\s*recommended\\s*\\]|[（(]\\s*推荐\\s*[)）]|[【\\[]\\s*推荐\\s*[】\\]])';
const RECOMMENDED_OPTION_START_RE = new RegExp(`^${RECOMMENDED_OPTION_TOKEN_SOURCE}`, 'iu');
const RECOMMENDED_OPTION_END_RE = new RegExp(`${RECOMMENDED_OPTION_TOKEN_SOURCE}$`, 'iu');

/**
 * Detect whether an ask-question option is explicitly marked as recommended
 * (either via boolean `recommended: true` or via explicit start/end markers
 * such as `(Recommended)`, `[Recommended]`, `（推荐）`, `(推荐)`, `【推荐】`, `[推荐]`).
 * Avoids false-positives on negative or mid-sentence prose.
 */
export function isRecommendedAskOption(option: AskOption): boolean {
  if (option.recommended === true) return true;
  const label = typeof option.label === 'string' ? option.label.trim() : '';
  if (!label) return false;
  return RECOMMENDED_OPTION_START_RE.test(label) || RECOMMENDED_OPTION_END_RE.test(label);
}

/**
 * Build initial selection Sets for each question, pre-selecting recommended option(s)
 * when present (first recommended for single-select; all recommended for multi-select),
 * and leaving questions without recommended options unselected.
 */
export function getDefaultAskQuestionSelections(questions: readonly AskQuestionItem[]): Array<Set<number>> {
  return questions.map((q) => {
    const options = q.options;
    if (!options || options.length === 0) return new Set<number>();
    const recommendedIndices: number[] = [];
    for (let i = 0; i < options.length; i++) {
      if (isRecommendedAskOption(options[i]!)) {
        recommendedIndices.push(i);
      }
    }
    if (recommendedIndices.length === 0) return new Set<number>();
    if (q.multiSelect) return new Set(recommendedIndices);
    return new Set([recommendedIndices[0]!]);
  });
}

export interface DefaultAskQuestionAnswer {
  answer: string;
  summaryLabel: string;
}

/**
 * Build an automatic recommended answer string (`[Header] label\n...`) and a
 * concise summary label ONLY when EVERY question in `questions` has at least
 * one recommended selection, so partial multi-question prompts never submit "skip".
 */
export function buildDefaultAskQuestionAnswer(
  questions: readonly AskQuestionItem[],
): DefaultAskQuestionAnswer | null {
  if (!Array.isArray(questions) || questions.length === 0) return null;
  const selections = getDefaultAskQuestionSelections(questions);
  const answerLines: string[] = [];
  const labelParts: string[] = [];

  for (let qi = 0; qi < questions.length; qi++) {
    const q = questions[qi]!;
    const selectedSet = selections[qi];
    if (!selectedSet || selectedSet.size === 0 || !q.options || q.options.length === 0) {
      return null;
    }
    const chosen = [...selectedSet]
      .sort((a, b) => a - b)
      .map((idx) => q.options![idx]?.label?.trim())
      .filter((label): label is string => Boolean(label));
    if (chosen.length === 0) return null;
    const joined = chosen.join(', ');
    const header = typeof q.header === 'string' ? q.header.trim() : '';
    answerLines.push(header ? `[${header}] ${joined}` : joined);
    labelParts.push(joined);
  }

  const answer = answerLines.join('\n');
  const rawSummary = labelParts.join(' · ');
  const summaryLabel = rawSummary.length <= 60 ? rawSummary : `${rawSummary.slice(0, 57)}...`;
  return { answer, summaryLabel };
}

/**
 * Deterministic semantic signature over question text, headers, multiSelect,
 * and option labels/descriptions/recommended status so UI surfaces reset cleanly
 * when options or recommendations update under the same toolUseId/eventId
 * without resetting on object-reference churn or timer ticks.
 */
export function getAskQuestionSignature(questions: readonly AskQuestionItem[]): string {
  return JSON.stringify(
    questions.map((q) => ({
      q: q.question,
      h: q.header ?? '',
      m: Boolean(q.multiSelect),
      o: (q.options ?? []).map((opt) => ({
        l: opt.label,
        d: opt.description ?? '',
        r: isRecommendedAskOption(opt),
      })),
    })),
  );
}

function stripAskQuestionToolNamespace(raw: string, targets: readonly string[]): string {
  let normalized = raw.trim();
  if (!normalized) return '';
  // Some ACP builds append inline invocation JSON after the tool title.
  const jsonIdx = normalized.search(/\s*[\[{]/);
  if (jsonIdx >= 0) normalized = normalized.slice(0, jsonIdx).trim();
  // Antigravity ACP prefixes tool titles with "Run ", "MCP Tool ", and/or "default_api:".
  normalized = normalized.replace(/^run\s+/i, '').trim();
  normalized = normalized.replace(/^mcp\s+tool\s+/i, '').trim();
  normalized = normalized.replace(/^default_api:/i, '').trim();
  if (!normalized || /\s/.test(normalized)) return normalized;

  const mcpColon = /^mcp:[A-Za-z0-9._-]+:(.+)$/u.exec(normalized);
  if (mcpColon) {
    return mcpColon[1]!;
  }
  const doubleUnderscore = /^mcp__[A-Za-z0-9._-]+__(.+)$/u.exec(normalized);
  if (doubleUnderscore) {
    return doubleUnderscore[1]!;
  }
  for (const target of targets) {
    if (!normalized.endsWith(`_${target}`) && !normalized.endsWith(`-${target}`)) continue;
    const prefix = normalized.slice(0, normalized.length - target.length);
    if (/^(?:mcp_[A-Za-z0-9._-]+_|imcodes[-_]memory(?:_[A-Za-z0-9]+)?[-_])$/u.test(prefix)) {
      return target;
    }
  }
  const slashOrColon = /^[A-Za-z0-9._-]+[/:](.+)$/u.exec(normalized);
  if (slashOrColon) {
    return slashOrColon[1]!;
  }
  const dotted = /^[A-Za-z0-9_-]+\.(.+)$/u.exec(normalized);
  if (dotted) {
    return dotted[1]!;
  }
  return normalized;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const ASK_USER_ROOT_KEYS = new Set(['questions', 'advisoryCouncil']);
const ASK_USER_ITEM_KEYS = new Set(['question', 'header', 'multiSelect', 'options']);
const ASK_USER_OPTION_KEYS = new Set(['label', 'description', 'recommended']);

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

/**
 * Strip known host/UI wrapper metadata (`toolSummary: string` injected by Antigravity /
 * ACP hosts onto MCP tool payloads) before validating against the strict `ask_user` schema.
 * Non-string `toolSummary` values and all other unexpected keys remain untouched so
 * schema validation continues to reject malformed inputs.
 */
function stripAskUserHostWrapperFields(rawInput: unknown): unknown {
  let candidate: unknown = rawInput;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{')) return rawInput;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return rawInput;
    }
  }
  if (!isPlainObject(candidate) || typeof candidate.toolSummary !== 'string') {
    return rawInput;
  }
  const { toolSummary: _ignoredToolSummary, ...rest } = candidate;
  return rest;
}

export type ParseMcpAskUserResult =
  | { ok: true; questions: AskQuestionItem[]; advisoryCouncil?: AskQuestionAdvisoryCouncilSummary }
  | { ok: false; error: string };

export function extractAskQuestionAdvisoryCouncilFromToolInput(
  rawInput: unknown,
): AskQuestionAdvisoryCouncilSummary | undefined {
  let candidate: unknown = rawInput;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!isPlainObject(candidate) || candidate.advisoryCouncil === undefined) {
    return undefined;
  }
  return normalizeAskQuestionAdvisoryCouncilSummary(candidate.advisoryCouncil);
}

/**
 * Single authoritative schema validator & normalizer for the `ask_user` MCP tool.
 * Enforces the exact `ask_user` JSON Schema shape across the MCP handler, Zod
 * boundary, `transport-relay`, and `jsonl-parse-core` so rejected `ask_user`
 * calls never silently render interactive cards or hide validation errors.
 */
export function parseMcpAskUserInput(rawInput: unknown): ParseMcpAskUserResult {
  let candidate: unknown = rawInput;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{')) {
      return { ok: false, error: 'ask_user input must be a JSON object with a questions array' };
    }
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: 'ask_user input is not valid JSON' };
    }
  }
  if (!isPlainObject(candidate) || !hasOnlyKeys(candidate, ASK_USER_ROOT_KEYS)) {
    return { ok: false, error: 'ask_user requires a plain object containing only questions' };
  }
  if (!Array.isArray(candidate.questions) || candidate.questions.length === 0) {
    return { ok: false, error: 'ask_user requires at least one non-empty question' };
  }

  const normalized: AskQuestionItem[] = [];
  for (const item of candidate.questions) {
    if (!isPlainObject(item) || !hasOnlyKeys(item, ASK_USER_ITEM_KEYS)) {
      return { ok: false, error: 'ask_user question entries must match the schema' };
    }
    if (typeof item.question !== 'string' || !item.question.trim()) {
      return { ok: false, error: 'ask_user requires at least one non-empty question' };
    }
    if (item.header !== undefined && typeof item.header !== 'string') {
      return { ok: false, error: 'ask_user question header must be a string' };
    }
    if (item.multiSelect !== undefined && typeof item.multiSelect !== 'boolean') {
      return { ok: false, error: 'ask_user question multiSelect must be a boolean' };
    }

    let options: AskOption[] | undefined;
    if (item.options !== undefined) {
      if (!Array.isArray(item.options)) {
        return { ok: false, error: 'ask_user question options must be an array' };
      }
      const parsedOptions: AskOption[] = [];
      for (const opt of item.options) {
        if (!isPlainObject(opt) || !hasOnlyKeys(opt, ASK_USER_OPTION_KEYS)) {
          return { ok: false, error: 'ask_user option entries must be objects with label' };
        }
        if (typeof opt.label !== 'string' || !opt.label.trim()) {
          return { ok: false, error: 'ask_user option label must be a non-empty string' };
        }
        if (opt.description !== undefined && typeof opt.description !== 'string') {
          return { ok: false, error: 'ask_user option description must be a string' };
        }
        if (opt.recommended !== undefined && typeof opt.recommended !== 'boolean') {
          return { ok: false, error: 'ask_user option recommended must be a boolean' };
        }
        const description = opt.description?.trim();
        parsedOptions.push({
          label: opt.label.trim(),
          ...(description ? { description } : {}),
          ...(opt.recommended !== undefined ? { recommended: opt.recommended } : {}),
        });
      }
      if (parsedOptions.length > 0) options = parsedOptions;
    }

    const header = item.header?.trim();
    normalized.push({
      question: item.question,
      ...(header ? { header } : {}),
      ...(item.multiSelect !== undefined ? { multiSelect: item.multiSelect } : {}),
      ...(options ? { options } : {}),
    });
  }

  let advisoryCouncil: AskQuestionAdvisoryCouncilSummary | undefined;
  if (candidate.advisoryCouncil !== undefined) {
    advisoryCouncil = normalizeAskQuestionAdvisoryCouncilSummary(candidate.advisoryCouncil);
    if (!advisoryCouncil) {
      return { ok: false, error: 'ask_user advisoryCouncil summary must match the schema' };
    }
  }

  return {
    ok: true,
    questions: normalized,
    ...(advisoryCouncil ? { advisoryCouncil } : {}),
  };
}

export function isMcpAskUserToolName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  return stripAskQuestionToolNamespace(name, ['ask_user']) === 'ask_user';
}

export function canonicalAskQuestionToolName(name: unknown): AskQuestionToolName | null {
  if (typeof name !== 'string') return null;
  const normalized = stripAskQuestionToolNamespace(name, ALL_ASK_QUESTION_TARGETS);
  if (!normalized) return null;
  if (normalized === 'AskUserQuestion') return 'AskUserQuestion';
  if (ASK_QUESTION_ALIAS_NAMES.has(normalized)) return 'ask_question';
  return null;
}

export interface ResolvedAskQuestionToolCall {
  canonicalToolName: AskQuestionToolName;
  questions: AskQuestionItem[];
  advisoryCouncil?: AskQuestionAdvisoryCouncilSummary;
  isWrapper: boolean;
  isMcpAskUser: boolean;
  inputForEmptyCheck: unknown;
}

function extractInlineJsonSlice(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  const objIdx = name.indexOf('{');
  const arrIdx = name.indexOf('[');
  const startIdx = objIdx >= 0 && arrIdx >= 0
    ? Math.min(objIdx, arrIdx)
    : Math.max(objIdx, arrIdx);
  return startIdx >= 0 ? name.slice(startIdx) : undefined;
}

/**
 * Resolve either a direct ask-question/ask_user tool call (with optional ACP/MCP
 * namespace prefix) or a lazy `call_mcp_tool` bridge call wrapping one.
 * Strict `ask_user` calls (direct or wrapped) validate exclusively via
 * `parseMcpAskUserInput`; legacy native tools retain `extractAskQuestionsFromToolInput`.
 */
function isEmptyHostPlaceholderAfterStrip(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw === 'string' && raw.trim().length === 0) return true;
  let stripped = stripAskUserHostWrapperFields(raw);
  if (typeof stripped === 'string') {
    const trimmed = stripped.trim();
    if (!trimmed.startsWith('{')) return false;
    try {
      stripped = JSON.parse(trimmed);
    } catch {
      return false;
    }
  }
  return isPlainObject(stripped) && Object.keys(stripped).length === 0;
}

const CALL_MCP_WRAPPER_META_ONLY_KEYS = new Set([
  'ServerName',
  'serverName',
  'ToolName',
  'toolName',
  'tool',
  'name',
  'toolSummary',
]);
const CALL_MCP_WRAPPER_ALLOWED_KEYS = new Set([
  ...CALL_MCP_WRAPPER_META_ONLY_KEYS,
  'Arguments',
  'arguments',
  'args',
  'input',
]);

function parseJsonPlainObject(value: unknown): Record<string, unknown> | null {
  let candidate: unknown = value;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return isPlainObject(candidate) ? candidate : null;
}

function hasWrapperToolNameKey(record: Record<string, unknown>): boolean {
  return (
    Object.prototype.hasOwnProperty.call(record, 'ToolName')
    || Object.prototype.hasOwnProperty.call(record, 'toolName')
    || Object.prototype.hasOwnProperty.call(record, 'tool')
    || Object.prototype.hasOwnProperty.call(record, 'name')
  );
}

function hasWrapperArgKey(record: Record<string, unknown>): boolean {
  return (
    Object.prototype.hasOwnProperty.call(record, 'Arguments')
    || Object.prototype.hasOwnProperty.call(record, 'arguments')
    || Object.prototype.hasOwnProperty.call(record, 'args')
    || Object.prototype.hasOwnProperty.call(record, 'input')
  );
}

function isCallMcpWrapperRecord(record: Record<string, unknown>): boolean {
  if (!hasWrapperToolNameKey(record)) return false;
  return hasWrapperArgKey(record) || hasOnlyKeys(record, CALL_MCP_WRAPPER_META_ONLY_KEYS);
}

function resolveCallMcpWrapperRecord(
  record: Record<string, unknown>,
  outerName?: unknown,
): ResolvedAskQuestionToolCall | null {
  const wrappedName = record.ToolName ?? record.toolName ?? record.tool ?? record.name;
  const wrappedCanonical = canonicalAskQuestionToolName(wrappedName);
  if (!wrappedCanonical) return null;

  const outerIsMcpAskUser = isMcpAskUserToolName(outerName);
  const wrappedIsMcpAskUser = isMcpAskUserToolName(wrappedName);
  const wrappedArgs = record.Arguments ?? record.arguments ?? record.args ?? record.input;

  if (outerIsMcpAskUser || wrappedIsMcpAskUser) {
    // Preserve outer strict ask_user identity: reject mismatched non-ask_user inner aliases,
    // unexpected outer wrapper keys, and non-string outer toolSummary before validating Arguments.
    const invalidOuter =
      (outerIsMcpAskUser && !wrappedIsMcpAskUser)
      || !hasOnlyKeys(record, CALL_MCP_WRAPPER_ALLOWED_KEYS)
      || (record.toolSummary !== undefined && typeof record.toolSummary !== 'string');
    if (invalidOuter) {
      return {
        canonicalToolName: outerIsMcpAskUser ? (canonicalAskQuestionToolName(outerName) ?? wrappedCanonical) : wrappedCanonical,
        questions: [],
        isWrapper: true,
        isMcpAskUser: true,
        inputForEmptyCheck: record,
      };
    }
    const parsed = wrappedArgs !== undefined
      ? parseMcpAskUserInput(stripAskUserHostWrapperFields(wrappedArgs))
      : { ok: false as const, error: '' };
    return {
      canonicalToolName: wrappedCanonical,
      questions: parsed.ok ? parsed.questions : [],
      ...(parsed.ok && parsed.advisoryCouncil ? { advisoryCouncil: parsed.advisoryCouncil } : {}),
      isWrapper: true,
      isMcpAskUser: true,
      inputForEmptyCheck: wrappedArgs !== undefined ? stripAskUserHostWrapperFields(wrappedArgs) : wrappedArgs,
    };
  }

  const advisoryCouncil = extractAskQuestionAdvisoryCouncilFromToolInput(wrappedArgs);
  return {
    canonicalToolName: wrappedCanonical,
    questions: extractAskQuestionsFromToolInput(wrappedArgs),
    ...(advisoryCouncil ? { advisoryCouncil } : {}),
    isWrapper: true,
    isMcpAskUser: false,
    inputForEmptyCheck: wrappedArgs,
  };
}

export function resolveAskQuestionToolCall(
  name: unknown,
  rawInput: unknown,
): ResolvedAskQuestionToolCall | null {
  const directCanonical = canonicalAskQuestionToolName(name);
  if (directCanonical) {
    const candidateInput = !isEmptyHostPlaceholderAfterStrip(rawInput)
      ? rawInput
      : extractInlineJsonSlice(name);
    const parsedWrapper = parseJsonPlainObject(candidateInput);
    if (parsedWrapper && isCallMcpWrapperRecord(parsedWrapper)) {
      return resolveCallMcpWrapperRecord(parsedWrapper, name);
    }
    const isMcpAskUser = isMcpAskUserToolName(name);
    if (isMcpAskUser) {
      const parsed = candidateInput !== undefined
        ? parseMcpAskUserInput(stripAskUserHostWrapperFields(candidateInput))
        : { ok: false as const, error: '' };
      return {
        canonicalToolName: directCanonical,
        questions: parsed.ok ? parsed.questions : [],
        ...(parsed.ok && parsed.advisoryCouncil ? { advisoryCouncil: parsed.advisoryCouncil } : {}),
        isWrapper: false,
        isMcpAskUser: true,
        inputForEmptyCheck: rawInput !== undefined ? stripAskUserHostWrapperFields(rawInput) : rawInput,
      };
    }
    const questionsFromInput = extractAskQuestionsFromToolInput(rawInput);
    const questions = questionsFromInput.length > 0
      ? questionsFromInput
      : extractAskQuestionsFromToolName(name);
    const advisoryCouncil = extractAskQuestionAdvisoryCouncilFromToolInput(rawInput)
      ?? extractAskQuestionAdvisoryCouncilFromToolInput(extractInlineJsonSlice(name));
    return {
      canonicalToolName: directCanonical,
      questions,
      ...(advisoryCouncil ? { advisoryCouncil } : {}),
      isWrapper: false,
      isMcpAskUser: false,
      inputForEmptyCheck: rawInput,
    };
  }
  if (!isCallMcpToolName(name)) return null;

  const wrapperInput: unknown = !isEmptyHostPlaceholderAfterStrip(rawInput)
    ? rawInput
    : extractInlineJsonSlice(name);
  const record = parseJsonPlainObject(wrapperInput);
  if (!record) return null;
  return resolveCallMcpWrapperRecord(record, name);
}

function isCallMcpToolName(name: unknown): boolean {
  return typeof name === 'string' && stripAskQuestionToolNamespace(name, ['call_mcp_tool']) === 'call_mcp_tool';
}

export function isAskQuestionToolName(name: unknown): boolean {
  return canonicalAskQuestionToolName(name) !== null;
}

function collectToolCallPayloadCandidates(
  payload: Record<string, unknown>,
  fallbackText?: string,
): unknown[] {
  const hasCallPayloadInput = Object.prototype.hasOwnProperty.call(payload, '_callPayloadInput');
  return [
    hasCallPayloadInput ? payload._callPayloadInput : payload.input,
    (payload._callDetail as Record<string, unknown> | undefined)?.input,
    (payload.detail as Record<string, unknown> | undefined)?.input,
    (payload._resultDetail as Record<string, unknown> | undefined)?.input,
    (payload._callDetail as Record<string, unknown> | undefined)?.raw,
    (payload.detail as Record<string, unknown> | undefined)?.raw,
    (payload._resultDetail as Record<string, unknown> | undefined)?.raw,
    ...(fallbackText !== undefined ? [fallbackText] : []),
  ];
}

function selectStrictAskInputCandidate(
  payload: Record<string, unknown>,
  fallbackText?: string,
): unknown {
  for (const candidate of collectToolCallPayloadCandidates(payload)) {
    if (!isEmptyHostPlaceholderAfterStrip(candidate)) {
      return candidate;
    }
  }
  if (
    typeof fallbackText === 'string'
    && fallbackText.trim().startsWith('{')
    && !isEmptyHostPlaceholderAfterStrip(fallbackText)
  ) {
    return fallbackText;
  }
  return undefined;
}

export function resolveAskQuestionToolCallPayload(
  payload: Record<string, unknown> | undefined,
  fallbackText?: string,
): ResolvedAskQuestionToolCall | null {
  if (!payload || typeof payload !== 'object') return null;
  if (isAskQuestionToolName(payload.tool)) {
    const candidate = selectStrictAskInputCandidate(payload, fallbackText);
    const parsedWrapper = parseJsonPlainObject(candidate);
    if (parsedWrapper && isCallMcpWrapperRecord(parsedWrapper)) {
      return resolveCallMcpWrapperRecord(parsedWrapper, payload.tool);
    }
    return resolveAskQuestionToolCall(payload.tool, candidate);
  }
  if (!isCallMcpToolName(payload.tool)) return null;
  return resolveAskQuestionToolCall(payload.tool, selectStrictAskInputCandidate(payload, fallbackText));
}

export function isPotentialAskQuestionToolCallPayload(
  payload: Record<string, unknown> | undefined,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  return isAskQuestionToolName(payload.tool) || isCallMcpToolName(payload.tool);
}

export function isAskQuestionToolCallPayload(
  payload: Record<string, unknown> | undefined,
  fallbackText?: string,
): boolean {
  return resolveAskQuestionToolCallPayload(payload, fallbackText) !== null;
}

export function isMcpAskUserToolCallPayloadIdentity(
  payload: Record<string, unknown> | undefined,
  fallbackText?: string,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (isMcpAskUserToolName(payload.tool)) return true;
  return resolveAskQuestionToolCallPayload(payload, fallbackText)?.isMcpAskUser === true;
}

export function isMcpAskUserToolCallPayload(
  payload: Record<string, unknown> | undefined,
  fallbackText?: string,
): boolean {
  const resolved = resolveAskQuestionToolCallPayload(payload, fallbackText);
  return resolved?.isMcpAskUser === true && resolved.questions.length > 0;
}

export function isAsyncFallbackMcpAskToolCallEvent(event: {
  type: string;
  payload?: Record<string, unknown>;
}): boolean {
  return event.type === 'tool.call'
    && event.payload?._toolFailed !== true
    && isMcpAskUserToolCallPayload(event.payload);
}

export function extractToolResultIdentity(payload: Record<string, unknown> | undefined): string {
  if (!payload || typeof payload !== 'object') return '';
  for (const key of ['toolCallId', 'toolUseId', 'callId', 'id'] as const) {
    const raw = payload[key];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) return trimmed;
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      return String(raw);
    }
  }
  return '';
}

export function isFailedToolResultPayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const hasErrorField = typeof payload.error === 'string'
    ? payload.error.trim().length > 0
    : Boolean(payload.error);
  return hasErrorField
    || payload._toolFailed === true
    || payload._isError === true
    || payload.isError === true
    || payload.is_error === true
    || payload.status === 'error';
}

export function normalizeAskQuestionsPayload(raw: unknown): AskQuestionItem[] {
  if (!Array.isArray(raw)) return [];
  const normalized: AskQuestionItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const question = typeof record.question === 'string' ? record.question : '';
    if (!question.trim()) continue;
    const header = typeof record.header === 'string' && record.header.trim()
      ? record.header.trim()
      : undefined;
    const multiSelect = typeof record.multiSelect === 'boolean'
      ? record.multiSelect
      : typeof record.is_multi_select === 'boolean'
        ? record.is_multi_select
        : typeof record.multiple === 'boolean'
          ? record.multiple
          : undefined;
    const rawOptions = Array.isArray(record.options)
      ? record.options
      : Array.isArray(record.choices)
        ? record.choices
        : undefined;
    let options: AskOption[] | undefined;
    if (rawOptions) {
      const parsedOptions: AskOption[] = [];
      for (const opt of rawOptions) {
        if (typeof opt === 'string') {
          const label = opt.trim();
          if (label) parsedOptions.push({ label });
          continue;
        }
        if (!opt || typeof opt !== 'object') continue;
        const optRecord = opt as Record<string, unknown>;
        const label = typeof optRecord.label === 'string' ? optRecord.label.trim() : '';
        if (!label) continue;
        const description = typeof optRecord.description === 'string' && optRecord.description.trim()
          ? optRecord.description.trim()
          : undefined;
        const recommended = typeof optRecord.recommended === 'boolean'
          ? optRecord.recommended
          : typeof optRecord.isRecommended === 'boolean'
            ? optRecord.isRecommended
            : typeof optRecord.is_recommended === 'boolean'
              ? optRecord.is_recommended
              : undefined;
        parsedOptions.push({
          label,
          ...(description ? { description } : {}),
          ...(recommended !== undefined ? { recommended } : {}),
        });
      }
      if (parsedOptions.length > 0) options = parsedOptions;
    }
    normalized.push({
      question,
      ...(header ? { header } : {}),
      ...(multiSelect !== undefined ? { multiSelect } : {}),
      ...(options ? { options } : {}),
    });
  }
  return normalized;
}

/**
 * Parse an ordered `AskQuestionDialog` answer string (`[Header] value\n...`)
 * into per-question answer arrays (splitting multi-select `, ` when applicable
 * and mapping `skip` / empty text to `[]`).
 */
export function parseAskQuestionAnswers(
  questions: ReadonlyArray<{ header?: string; multiSelect?: boolean }>,
  answer: string,
): string[][] {
  let remaining = answer;
  const parsed: string[][] = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const header = typeof q.header === 'string' ? q.header.trim() : '';
    if (header) {
      const prefix = `[${header}] `;
      if (remaining.startsWith(prefix)) remaining = remaining.slice(prefix.length);
    }
    const next = questions[i + 1];
    const nextHeader = next && typeof next.header === 'string' ? next.header.trim() : '';
    const boundary = next
      ? (nextHeader ? remaining.indexOf(`\n[${nextHeader}] `) : remaining.indexOf('\n'))
      : -1;
    const text = (boundary < 0 ? remaining : remaining.slice(0, boundary)).trim();
    if (!text || text === 'skip') {
      parsed.push([]);
    } else if (q.multiSelect) {
      const items = text.split(', ').map((part) => part.trim()).filter(Boolean);
      parsed.push(items);
    } else {
      parsed.push([text]);
    }
    remaining = boundary < 0 ? '' : remaining.slice(boundary + 1);
  }
  return parsed;
}

export function extractAskQuestionsFromToolInput(rawInput: unknown): AskQuestionItem[] {
  let candidate: unknown = rawInput;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return [];
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!candidate || typeof candidate !== 'object') return [];
  if (Array.isArray(candidate)) {
    return normalizeAskQuestionsPayload(candidate);
  }
  const obj = candidate as Record<string, unknown>;
  if (Array.isArray(obj.questions)) {
    return normalizeAskQuestionsPayload(obj.questions);
  }
  if (typeof obj.question === 'string' && obj.question.trim()) {
    return normalizeAskQuestionsPayload([obj]);
  }
  return [];
}

export function extractAskQuestionsFromToolName(name: unknown): AskQuestionItem[] {
  if (isCallMcpToolName(name) || isMcpAskUserToolName(name)) {
    return resolveAskQuestionToolCall(name, undefined)?.questions ?? [];
  }
  if (canonicalAskQuestionToolName(name) === null || typeof name !== 'string') return [];
  const slice = extractInlineJsonSlice(name);
  if (!slice) return [];
  return extractAskQuestionsFromToolInput(slice);
}

export function extractAskQuestionsFromToolCallPayload(
  payload: Record<string, unknown> | undefined,
  fallbackText?: string,
): AskQuestionItem[] {
  if (!payload || typeof payload !== 'object') {
    return fallbackText ? extractAskQuestionsFromToolInput(fallbackText) : [];
  }
  if (isCallMcpToolName(payload.tool) || (typeof payload.tool === 'string' && isMcpAskUserToolName(payload.tool))) {
    const candidate = selectStrictAskInputCandidate(payload, fallbackText);
    return resolveAskQuestionToolCall(payload.tool, candidate)?.questions ?? [];
  }
  const candidates = collectToolCallPayloadCandidates(payload, fallbackText);
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    const questions = extractAskQuestionsFromToolInput(candidate);
    if (questions.length > 0) return questions;
  }
  if (typeof payload.tool === 'string') {
    return extractAskQuestionsFromToolName(payload.tool);
  }
  return [];
}

export function resolveAskQuestionEventToolUseId(event: {
  eventId?: string;
  type: string;
  payload?: Record<string, unknown>;
}): string {
  const payload = event.payload;
  if (event.type === 'ask.question') {
    const raw = payload?.toolUseId;
    return typeof raw === 'string' ? raw : String(raw ?? '');
  }
  for (const candidate of [payload?.toolUseId, payload?.toolCallId, payload?.id, event.eventId]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  }
  return '';
}

/**
 * True when a `tool.result` payload represents an MCP `ask_user` surfacing
 * confirmation (`{ status: 'ok', surfaced: true, ... }` or `'surfaced'`),
 * NOT a human answer closing the interactive prompt.
 */
export function isMcpSurfacedAskResultPayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.surfaced === true) return true;
  const raw = payload.output ?? payload.result ?? payload.text;
  if (isPlainObject(raw) && raw.surfaced === true) return true;
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^surfaced$/i.test(trimmed)) return true;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed) && parsed.surfaced === true) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Extract a non-empty answer string from a native interactive question's
 * `tool.result` payload, excluding failed results and MCP `surfaced` acks.
 */
export function readAnsweredNativeAskToolResultText(payload: Record<string, unknown> | undefined): string {
  if (!payload || typeof payload !== 'object') return '';
  if (isFailedToolResultPayload(payload)) return '';
  if (isMcpSurfacedAskResultPayload(payload)) return '';
  const raw = payload.output ?? payload.result ?? payload.text;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * Determine whether a native interactive question's `tool.result` payload
 * represents a completed (non-failed, non-`surfaced`) resolution — even when
 * the payload uses a non-standard shape with no readable answer text.
 * Rejects summary-truncated frames (`options.summary` or `preview`-only payloads
 * lacking raw completion/output/error fields) so stripped summaries never false-close.
 */
export function isCompletedNativeAskToolResultPayload(
  payload: Record<string, unknown> | undefined,
  options?: { summary?: boolean },
): boolean {
  if (options?.summary) return false;
  if (!payload || typeof payload !== 'object') return false;
  if (isFailedToolResultPayload(payload)) return false;
  if (isMcpSurfacedAskResultPayload(payload)) return false;
  if (
    isPlainObject(payload.preview)
    && payload.output === undefined
    && payload.result === undefined
    && payload.text === undefined
    && payload.completed === undefined
    && payload.ok === undefined
  ) {
    return false;
  }
  return true;
}

/**
 * Determine whether an event represents a non-blocking (async) ask question
 * that must not be dismissed by ordinary chat replies.
 */
export function isNonBlockingAskQuestion(event: { type: string; payload?: Record<string, unknown> }): boolean {
  return event.type === 'ask.question'
    && (event.payload?.nonBlocking === true || isCodexAsyncQuestionId(event.payload?.toolUseId));
}
