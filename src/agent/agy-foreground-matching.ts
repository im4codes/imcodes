import { stripNonWhitespaceControlChars } from '../../shared/text-sanitize.js';
import {
  type AgyInteractiveAnswerPayload,
  type AgyTranscriptRow,
} from './agy-transcript-bridge.js';
import { isAgyInteractiveTool, isAgySubagentTool } from './agy-subagents.js';

export const PREFIX_MIN_LENGTH = 80;
const PREFIX_PROBE_LENGTH = 160;
const USER_REQUEST_TAG_RE = /<\/?USER_REQUEST>/gi;
const TRAILING_META_RE = /^\s*(?:<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)\b[\s\S]*)?$/i;
const METADATA_BLOCK_RE = /^<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)\b[^>]*>[\s\S]*?<\/\1>/i;
const TRUNCATION_SUFFIX_RE = /(?:\s*\.{3,}|\s*…|\s*\[truncated\]|\s*<truncated(?:\s+[\d,]+\s+bytes)?\s*>)+$/i;
const SLASH_COMMAND_TOKEN_RE = /(?:^|[^\p{L}\p{N}_/])(\/[a-z][a-z0-9_-]*)(?=$|[^\p{L}\p{N}_/])/giu;
const TRAILING_SLASH_TOKEN_RE = /\s*(\/[a-z][a-z0-9_-]*)$/i;
const ONLY_SLASH_TOKENS_RE = /^(?:\s*\/[a-z][a-z0-9_-]*)+$/i;
const MAX_SLASH_ECHO_PEEL = 16;
const NATIVE_MESSAGE_WAKEUP_RE = /\[Message\].*sender=/;
const MESSAGE_HEADER_LINE_RE = /^\[Message\](?=\s|$)/;
const MESSAGE_HEADER_MULTILINE_RE = /(?:^|\n)\[Message\](?=\s|$)/;
const MESSAGE_HEADER_SENDER_RE = /(?:^|\s)sender=([^\s]+)/g;
const MESSAGE_HEADER_TIMESTAMP_RE = /(?:^|\s)timestamp=\S+/;
const MESSAGE_HEADER_CONTENT_RE = /(?:^|\s)content=/;
const COMMAND_OUTPUT_LINE_RE = /^Command output:\s*$/;
const SYSTEM_MESSAGE_CLOSE_RE = /^<\/SYSTEM_MESSAGE>\s*$/;
const SAFE_DECIMAL_STEP_RE = /^\d+$/;
const CONTEXT_INSTRUCTIONS_PREFIX = 'Context instructions:';
const ASK_QUESTION_ANSWER_TAIL_RE = /(?:^|\n)(Answer to your earlier question\(s\):\r?\n[\s\S]*)$/;
const AGY_ADVISORY_PREAMBLE_BLOCK_RE =
  /^(?:(?:# Recent project memory[^\r\n]*\r?\n)?<recent-project-memory\b[^>]*>[\s\S]*?<\/recent-project-memory>|(?:\[Related past work\]\r?\n)?<related-past-work\b[^>]*>[\s\S]*?<\/related-past-work>|(?:# Cloud skill documents[^\r\n]*\r?\n)?<cloud-skill-docs\b[^>]*>[\s\S]*?<\/cloud-skill-docs>|(?:# External MCP extensions[^\r\n]*\r?\n)?<external-mcp-extensions\b[^>]*>[\s\S]*?<\/external-mcp-extensions>)\s*/i;

export interface PromptAlias {
  text: string;
  normText: string;
  tagCount: number;
}

export interface MatchablePrompt {
  text?: string;
  normText?: string;
  tagCount?: number;
  aliases?: PromptAlias[];
}

export interface BoundMatchablePrompt extends MatchablePrompt {
  boundBody?: string;
  boundNormBody?: string;
}

export interface ParsedInputEnvelopes {
  kind: 'plain' | 'wrapped' | 'invalid';
  bodies: string[];
}

export function collapseWhitespace(text: string): string {
  return stripNonWhitespaceControlChars(text).replace(/\s+/g, ' ').trim();
}

export function normalizeNewlines(text: string): string {
  return stripNonWhitespaceControlChars(text).replace(/\r\n/g, '\n').trim();
}

export function countUserRequestTags(text: string): number {
  USER_REQUEST_TAG_RE.lastIndex = 0;
  return (text.match(USER_REQUEST_TAG_RE) ?? []).length;
}

function stripLeadingAdvisoryPreamble(text: string): string | undefined {
  let rest = stripNonWhitespaceControlChars(text).trimStart();
  let stripped = false;
  while (true) {
    const match = AGY_ADVISORY_PREAMBLE_BLOCK_RE.exec(rest);
    if (!match) break;
    stripped = true;
    rest = rest.slice(match[0].length);
  }
  const trimmed = rest.trim();
  return stripped && trimmed.length > 0 ? trimmed : undefined;
}

function extractEnvelopeHeaderFields(line: string): string {
  const rest = line.slice('[Message]'.length);
  const contentMatch = MESSAGE_HEADER_CONTENT_RE.exec(rest);
  return contentMatch ? rest.slice(0, contentMatch.index) : rest;
}

function parseOwnBackgroundTaskStep(sender: string, conversationId: string): number | undefined {
  const prefix = `${conversationId}/task-`;
  if (!sender.startsWith(prefix)) return undefined;
  const rawStep = sender.slice(prefix.length);
  if (!SAFE_DECIMAL_STEP_RE.test(rawStep)) return undefined;
  const step = Number(rawStep);
  return Number.isSafeInteger(step) && step >= 0 ? step : undefined;
}

/** True only when every real `[Message]` envelope in a SYSTEM_MESSAGE belongs to
 * `<conversationId>/task-<N>` with numeric `N > afterStep`. Fails closed otherwise. */
export function isOwnActiveTurnBackgroundTask(
  row: AgyTranscriptRow,
  conversationId?: string,
  afterStep?: number,
): boolean {
  if (row.type !== 'SYSTEM_MESSAGE') return false;
  if (!conversationId || conversationId.trim() !== conversationId) return false;
  if (afterStep === undefined || !Number.isFinite(afterStep)) return false;
  const content = row.content ?? '';
  if (!NATIVE_MESSAGE_WAKEUP_RE.test(content)) return false;

  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let envelopeCount = 0;
  let inCommandOutput = false;

  for (const line of lines) {
    if (SYSTEM_MESSAGE_CLOSE_RE.test(line)) {
      inCommandOutput = false;
      continue;
    }
    if (MESSAGE_HEADER_LINE_RE.test(line)) {
      const headerFields = extractEnvelopeHeaderFields(line);
      const hasTimestamp = MESSAGE_HEADER_TIMESTAMP_RE.test(headerFields);
      // Bare `[Message] ...` lines inside a task's Command output section are stdout,
      // whereas timestamped headers or headers outside Command output are real envelopes.
      if (envelopeCount > 0 && inCommandOutput && !hasTimestamp) {
        continue;
      }
      inCommandOutput = false;
      const senders = [...headerFields.matchAll(MESSAGE_HEADER_SENDER_RE)].map(match => match[1]);
      if (senders.length !== 1) return false;
      const taskStep = parseOwnBackgroundTaskStep(senders[0]!, conversationId);
      if (taskStep === undefined || taskStep <= afterStep) return false;
      envelopeCount += 1;
      continue;
    }
    if (envelopeCount > 0 && COMMAND_OUTPUT_LINE_RE.test(line)) {
      inCommandOutput = true;
    }
  }

  return envelopeCount > 0;
}

export function isAgyNativeMessageWakeup(
  row: AgyTranscriptRow,
  conversationId?: string,
  afterStep?: number,
): boolean {
  if (row.type !== 'SYSTEM_MESSAGE') return false;
  const content = row.content ?? '';
  if (conversationId === undefined) {
    return NATIVE_MESSAGE_WAKEUP_RE.test(content);
  }
  if (!NATIVE_MESSAGE_WAKEUP_RE.test(content) && !MESSAGE_HEADER_MULTILINE_RE.test(content)) {
    return false;
  }
  return !isOwnActiveTurnBackgroundTask(row, conversationId, afterStep);
}

export function isTerminalForegroundRow(row: AgyTranscriptRow | undefined): boolean {
  if (!row || row.type !== 'PLANNER_RESPONSE') return false;
  if (!row.tool_calls?.length) return true;
  if (row.tool_calls.some(call => typeof call?.name === 'string' && isAgySubagentTool(call.name))) {
    return false;
  }
  if (row.tool_calls.some(call => typeof call?.name === 'string' && isAgyInteractiveTool(call.name))) {
    return true;
  }
  return Boolean(row.content?.trim());
}

export function isNonSubagentToolFallbackRow(row: AgyTranscriptRow | undefined): boolean {
  if (!row || row.type !== 'PLANNER_RESPONSE') return false;
  if (!row.tool_calls?.length) return false;
  return !row.tool_calls.some(call => typeof call?.name === 'string' && isAgySubagentTool(call.name));
}

export function parseNativeInputEnvelopes(rawContent: string): ParsedInputEnvelopes {
  const content = stripNonWhitespaceControlChars(rawContent);
  const firstOpen = /^\s*<USER_REQUEST>/i.exec(content);
  if (!firstOpen) {
    return countUserRequestTags(content) === 0
      ? { kind: 'plain', bodies: [content] }
      : { kind: 'invalid', bodies: [] };
  }

  const bodies: string[] = [];
  let pos = 0;
  while (pos < content.length) {
    const wsMatch = /^\s*/.exec(content.slice(pos));
    if (wsMatch) pos += wsMatch[0].length;
    if (pos >= content.length) break;

    const rest = content.slice(pos);
    const openMatch = /^<USER_REQUEST>/i.exec(rest);
    if (!openMatch) {
      const metaMatch = METADATA_BLOCK_RE.exec(rest);
      if (metaMatch) {
        pos += metaMatch[0].length;
        continue;
      }
      if (TRAILING_META_RE.test(rest) && countUserRequestTags(rest) === 0) {
        break;
      }
      return { kind: 'invalid', bodies: [] };
    }

    const afterOpen = content.slice(pos + openMatch[0].length);
    USER_REQUEST_TAG_RE.lastIndex = 0;
    let depth = 1;
    let match: RegExpExecArray | null;
    let closed = false;
    while ((match = USER_REQUEST_TAG_RE.exec(afterOpen)) !== null) {
      if (match[0].startsWith('</')) {
        depth--;
        if (depth === 0) {
          bodies.push(afterOpen.slice(0, match.index));
          pos += openMatch[0].length + match.index + match[0].length;
          closed = true;
          break;
        }
      } else {
        depth++;
      }
    }

    if (!closed) {
      // Antigravity caps oversized USER_INPUT rows and appends a terminal native
      // truncation marker before the outer closing tag is ever written. Treat that
      // explicit marker as a truncated wrapped envelope; bare unclosed wrappers
      // remain invalid.
      if (TRUNCATION_SUFFIX_RE.test(afterOpen.trim())) {
        bodies.push(afterOpen);
        break;
      }
      return { kind: 'invalid', bodies: [] };
    }
  }

  return bodies.length > 0
    ? { kind: 'wrapped', bodies }
    : { kind: 'invalid', bodies: [] };
}

function matchesTruncatedEnvelopePrefix(strippedRow: string, normPrompt: string): boolean {
  if (normPrompt.length < PREFIX_MIN_LENGTH || strippedRow.length < PREFIX_MIN_LENGTH) return false;
  return normPrompt.startsWith(strippedRow);
}

function matchesTruncatedPlainPrefix(normRow: string, normPrompt: string): boolean {
  if (normPrompt.length < PREFIX_MIN_LENGTH || normRow.length < PREFIX_MIN_LENGTH) return false;
  const probeLen = Math.min(PREFIX_PROBE_LENGTH, normPrompt.length, normRow.length);
  if (probeLen < PREFIX_MIN_LENGTH) return false;
  const probe = normPrompt.slice(0, probeLen);
  const idx = normRow.indexOf(probe);
  if (idx < 0) return false;
  return normPrompt.startsWith(normRow.slice(idx));
}

function selectUnambiguousPrefixMatch<T extends MatchablePrompt>(matches: T[]): T | undefined {
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const distinct = new Set(matches.map(p => p.normText));
    if (distinct.size === 1) return matches[0];
  }
  return undefined;
}

function extractSlashTokens(text: string, target = new Set<string>()): Set<string> {
  SLASH_COMMAND_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SLASH_COMMAND_TOKEN_RE.exec(text)) !== null) {
    target.add(match[1].toLowerCase());
  }
  return target;
}

function isOnlyAllowedSlashEcho(tail: string, allowedTokens: Set<string>): boolean {
  if (allowedTokens.size === 0 || !ONLY_SLASH_TOKENS_RE.test(tail)) return false;
  const tokens = tail.match(/\/[a-z][a-z0-9_-]*/gi);
  return Boolean(tokens && tokens.length > 0 && tokens.every(tok => allowedTokens.has(tok.toLowerCase())));
}

function stripAllowedTrailingSlashEchoVariants(candidate: string, allowedTokens: Set<string>): string[] {
  if (allowedTokens.size === 0) return [];
  const variants: string[] = [];
  let current = stripNonWhitespaceControlChars(candidate).trim();
  for (let i = 0; i < MAX_SLASH_ECHO_PEEL; i++) {
    const m = TRAILING_SLASH_TOKEN_RE.exec(current);
    if (!m) break;
    if (!allowedTokens.has(m[1].toLowerCase())) break;
    const next = current.slice(0, m.index).trimEnd();
    if (!next) break;
    variants.push(next);
    current = next;
  }
  return variants;
}

function hasContextCompanionRelation(aRaw: string, bRaw: string): boolean {
  const check = (withCtx: string, withoutCtx: string): boolean => {
    const w = normalizeNewlines(withCtx);
    const b = normalizeNewlines(withoutCtx);
    const bNorm = collapseWhitespace(b);
    const prefix = `${CONTEXT_INSTRUCTIONS_PREFIX}\n`;
    if (!w.startsWith(prefix) || !b || !bNorm || b.startsWith(prefix)) return false;
    if (w.endsWith(`\n\n${b}`)) return true;
    let sep = w.indexOf('\n\n');
    while (sep >= 0) {
      const tail = w.slice(sep + 2).trim();
      if (tail === b || collapseWhitespace(tail) === bNorm) return true;
      sep = w.indexOf('\n\n', sep + 2);
    }
    return false;
  };
  return check(aRaw, bRaw) || check(bRaw, aRaw);
}

function matchesMiddleTruncatedTarget(
  targetText: string,
  targetNorm: string,
  normPrefix: string,
  normSuffix: string,
  allowedSlashTokens: Set<string>,
): boolean {
  const matchesPair = (candidateNorm: string): boolean => {
    if (candidateNorm.length <= normPrefix.length) return false;
    if (!candidateNorm.startsWith(normPrefix)) return false;
    if (candidateNorm.endsWith(normSuffix)) return true;
    for (const peeled of stripAllowedTrailingSlashEchoVariants(normSuffix, allowedSlashTokens)) {
      const peeledNorm = collapseWhitespace(peeled);
      if (peeledNorm && candidateNorm.endsWith(peeledNorm)) return true;
    }
    return false;
  };
  if (matchesPair(targetNorm)) return true;
  const normalized = normalizeNewlines(targetText);
  const ctxPrefix = `${CONTEXT_INSTRUCTIONS_PREFIX}\n`;
  if (normalized.startsWith(ctxPrefix)) {
    let sep = normalized.indexOf('\n\n');
    while (sep >= 0) {
      const tailNorm = collapseWhitespace(normalized.slice(sep + 2));
      if (tailNorm && matchesPair(tailNorm)) return true;
      sep = normalized.indexOf('\n\n', sep + 2);
    }
  }
  return false;
}

export function promptMatchTargets(prompt: MatchablePrompt): PromptAlias[] {
  const targets: PromptAlias[] = [];
  if (prompt.text) {
    targets.push({
      text: prompt.text,
      normText: prompt.normText ?? collapseWhitespace(prompt.text),
      tagCount: prompt.tagCount ?? countUserRequestTags(prompt.text),
    });
  }
  if (prompt.aliases) targets.push(...prompt.aliases);
  return targets;
}

function promptAllowedSlashTokens(prompt: BoundMatchablePrompt, includeBound = false): Set<string> {
  const tokens = new Set<string>();
  for (const t of promptMatchTargets(prompt)) {
    extractSlashTokens(t.normText, tokens);
  }
  if (includeBound && prompt.boundNormBody) {
    extractSlashTokens(prompt.boundNormBody, tokens);
  }
  return tokens;
}

function matchesTargetOrCompanionWithSlashEcho(
  candidateBody: string,
  candidateNorm: string,
  targets: PromptAlias[],
  allowedSlashTokens: Set<string>,
  requireZeroTagCount = false,
): boolean {
  const cleanCandidate = stripNonWhitespaceControlChars(candidateBody);
  const candidateTrim = cleanCandidate.trim();
  const matchesTarget = (body: string, trim: string, norm: string, t: PromptAlias): boolean => {
    if (requireZeroTagCount && t.tagCount !== 0) return false;
    if (!t.normText) return false;
    const cleanTargetTrim = stripNonWhitespaceControlChars(t.text).trim();
    if (body === t.text || trim === t.text.trim() || trim === cleanTargetTrim) return true;
    if (norm === t.normText) return true;
    if (hasContextCompanionRelation(t.text, body)) return true;
    if (allowedSlashTokens.size > 0) {
      if (cleanTargetTrim.length > 0 && trim.startsWith(cleanTargetTrim)) {
        const tail = trim.slice(cleanTargetTrim.length);
        if (tail.length > 0 && isOnlyAllowedSlashEcho(tail, allowedSlashTokens)) return true;
      }
      if (norm.startsWith(t.normText)) {
        const tail = norm.slice(t.normText.length);
        if (tail.length > 0 && isOnlyAllowedSlashEcho(tail, allowedSlashTokens)) return true;
      }
    }
    return false;
  };

  if (targets.some(t => matchesTarget(cleanCandidate, candidateTrim, candidateNorm, t))) {
    return true;
  }

  for (const peeled of stripAllowedTrailingSlashEchoVariants(cleanCandidate, allowedSlashTokens)) {
    const peeledNorm = collapseWhitespace(peeled);
    if (!peeledNorm) continue;
    if (targets.some(t =>
      (!requireZeroTagCount || t.tagCount === 0)
      && t.normText.length > 0
      && (peeled === stripNonWhitespaceControlChars(t.text).trim()
        || peeledNorm === t.normText
        || hasContextCompanionRelation(t.text, peeled)),
    )) {
      return true;
    }
  }
  return false;
}

export function promptMatchesBoundCompanionBody(
  prompt: BoundMatchablePrompt,
  candidateBody: string,
  isPlain: boolean,
): boolean {
  const targets = promptMatchTargets(prompt);
  if (prompt.boundBody) {
    targets.push({
      text: prompt.boundBody,
      normText: prompt.boundNormBody ?? collapseWhitespace(prompt.boundBody),
      tagCount: countUserRequestTags(prompt.boundBody),
    });
  }
  if (targets.length === 0) return false;

  const candidateTrim = stripNonWhitespaceControlChars(candidateBody).trim();
  const candidateNorm = collapseWhitespace(candidateBody);
  if (!candidateNorm) return false;

  const allowedSlashTokens = promptAllowedSlashTokens(prompt, true);
  if (matchesTargetOrCompanionWithSlashEcho(candidateBody, candidateNorm, targets, allowedSlashTokens)) {
    return true;
  }

  if (!TRUNCATION_SUFFIX_RE.test(candidateTrim)) return false;
  const strippedRow = collapseWhitespace(candidateTrim.replace(TRUNCATION_SUFFIX_RE, ''));
  if (!strippedRow) return false;
  if (!isPlain) {
    return targets.some(t => matchesTruncatedEnvelopePrefix(strippedRow, t.normText));
  }
  return targets.some(t => t.tagCount === 0 && matchesTruncatedPlainPrefix(strippedRow, t.normText));
}

export function matchConcatenatedPrompts<T extends MatchablePrompt>(
  body: string,
  candidates: T[],
  requireZeroTagCount = false,
): Array<{ prompt: T; boundBody: string }> | undefined {
  if (candidates.length < 2) return undefined;
  let remaining = collapseWhitespace(body);
  if (!remaining) return undefined;

  const used = new Set<T>();
  const matched: Array<{ prompt: T; boundBody: string }> = [];
  const combinedAllowedSlashTokens = new Set<string>();

  while (remaining.length > 0) {
    let bestLen = 0;
    const bestMatches: Array<{ prompt: T; normBody: string }> = [];

    for (const p of candidates) {
      if (used.has(p)) continue;
      for (const t of promptMatchTargets(p)) {
        if (requireZeroTagCount && t.tagCount !== 0) continue;
        if (!t.normText || !remaining.startsWith(t.normText)) continue;
        if (t.normText.length > bestLen) {
          bestLen = t.normText.length;
          bestMatches.length = 0;
          bestMatches.push({ prompt: p, normBody: t.normText });
        } else if (t.normText.length === bestLen) {
          bestMatches.push({ prompt: p, normBody: t.normText });
        }
      }
    }

    if (bestMatches.length === 0) break;
    const chosen = selectUnambiguousPrefixMatch(bestMatches.map(m => m.prompt));
    if (!chosen) return undefined;
    const chosenEntry = bestMatches.find(m => m.prompt === chosen)!;
    used.add(chosen);
    matched.push({ prompt: chosen, boundBody: chosenEntry.normBody });
    for (const tok of promptAllowedSlashTokens(chosen)) combinedAllowedSlashTokens.add(tok);
    remaining = remaining.slice(bestLen).trimStart();
  }

  if (matched.length < 2) return undefined;
  if (remaining.length > 0 && !isOnlyAllowedSlashEcho(remaining, combinedAllowedSlashTokens)) {
    return undefined;
  }
  return matched;
}

export function matchSingleWrappedBody<T extends MatchablePrompt>(
  body: string,
  unbound: T[],
  requireZeroTagCount = false,
): Array<{ prompt: T; boundBody: string }> {
  const normRow = collapseWhitespace(body);
  if (!normRow) return [];

  const targetOk = (t: PromptAlias) => (!requireZeroTagCount || t.tagCount === 0) && t.normText.length > 0;

  const exactWrapped = unbound.find(p =>
    promptMatchTargets(p).some(t => targetOk(t) && (body === t.text || body.trim() === t.text.trim())),
  );
  if (exactWrapped) return [{ prompt: exactWrapped, boundBody: body }];

  const normFull = unbound.find(p =>
    promptMatchTargets(p).some(t => targetOk(t) && normRow === t.normText),
  );
  if (normFull) return [{ prompt: normFull, boundBody: body }];

  const companion = unbound.find(p =>
    promptMatchTargets(p).some(t => targetOk(t) && hasContextCompanionRelation(t.text, body)),
  );
  if (companion) return [{ prompt: companion, boundBody: body }];

  const slashEchoMatches = unbound.filter(p =>
    matchesTargetOrCompanionWithSlashEcho(body, normRow, promptMatchTargets(p), promptAllowedSlashTokens(p), requireZeroTagCount),
  );
  const slashEchoWinner = selectUnambiguousPrefixMatch(slashEchoMatches);
  if (slashEchoWinner) return [{ prompt: slashEchoWinner, boundBody: body }];

  const concatenated = matchConcatenatedPrompts(body, unbound, requireZeroTagCount);
  if (concatenated) return concatenated;

  const trimmedBody = stripNonWhitespaceControlChars(body).trim();
  if (!TRUNCATION_SUFFIX_RE.test(trimmedBody)) return [];
  const strippedRow = collapseWhitespace(trimmedBody.replace(TRUNCATION_SUFFIX_RE, ''));
  const prefixMatches = unbound.filter(p =>
    promptMatchTargets(p).some(t => targetOk(t) && matchesTruncatedEnvelopePrefix(strippedRow, t.normText)),
  );
  const winner = selectUnambiguousPrefixMatch(prefixMatches);
  return winner ? [{ prompt: winner, boundBody: body }] : [];
}

/** Strict full-body matching for deferred interactive prompts (no substring `includes`,
 * no unanchored plain truncation `indexOf`). */
export function matchDeferredBody<T extends MatchablePrompt>(
  body: string,
  candidates: T[],
  isPlain: boolean,
): Array<{ prompt: T; boundBody: string }> {
  const pool = isPlain
    ? candidates.filter(p => p.tagCount === 0 && (p.normText?.length ?? 0) > 0)
    : candidates;
  if (pool.length === 0) return [];
  return matchSingleWrappedBody(body, pool, isPlain);
}

export function matchPlainBody<T extends MatchablePrompt>(
  content: string,
  normRaw: string,
  unbound: T[],
): Array<{ prompt: T; boundBody: string }> {
  if (!normRaw) return [];
  const plainCandidates = unbound.filter(p => p.tagCount === 0 && (p.normText?.length ?? 0) > 0);
  if (plainCandidates.length === 0) return [];

  const concatenated = matchConcatenatedPrompts(content, plainCandidates, true);
  if (concatenated) return concatenated;

  // Legacy substring wrapper matching applies only to the original primary payload text,
  // never to structured companion aliases (which must match via exact/normalized equality,
  // strict Context paragraph relation, slash-echo, concatenation, or explicit truncation markers).
  const exactPlain = plainCandidates.find(p => p.text !== undefined && content.includes(p.text));
  if (exactPlain) return [{ prompt: exactPlain, boundBody: content }];

  const normPlain = plainCandidates.find(p => p.normText !== undefined && p.normText.length > 0 && normRaw.includes(p.normText));
  if (normPlain) return [{ prompt: normPlain, boundBody: content }];

  const companionPlain = plainCandidates.find(p =>
    promptMatchTargets(p).some(t => t.normText.length > 0 && hasContextCompanionRelation(t.text, content)),
  );
  if (companionPlain) return [{ prompt: companionPlain, boundBody: content }];

  const slashEchoMatches = plainCandidates.filter(p =>
    matchesTargetOrCompanionWithSlashEcho(content, normRaw, promptMatchTargets(p), promptAllowedSlashTokens(p), true),
  );
  const slashEchoWinner = selectUnambiguousPrefixMatch(slashEchoMatches);
  if (slashEchoWinner) return [{ prompt: slashEchoWinner, boundBody: content }];

  const trimmedContent = stripNonWhitespaceControlChars(content).trim();
  if (!TRUNCATION_SUFFIX_RE.test(trimmedContent)) return [];
  const strippedRow = collapseWhitespace(trimmedContent.replace(TRUNCATION_SUFFIX_RE, ''));
  const prefixMatches = plainCandidates.filter(p =>
    promptMatchTargets(p).some(t => t.tagCount === 0 && matchesTruncatedPlainPrefix(strippedRow, t.normText)),
  );
  const winner = selectUnambiguousPrefixMatch(prefixMatches);
  return winner ? [{ prompt: winner, boundBody: content }] : [];
}

function matchAskQuestionAnswerCandidate<T extends MatchablePrompt>(
  candidate: string,
  unbound: T[],
): { prompt: T; boundBody: string } | undefined {
  const trimmed = stripNonWhitespaceControlChars(candidate).trim();
  if (!trimmed) return undefined;
  const norm = collapseWhitespace(candidate);
  if (!norm) return undefined;

  const exact = selectUnambiguousPrefixMatch(unbound.filter(p =>
    promptMatchTargets(p).some(t => t.normText.length > 0 && (candidate === t.text || trimmed === stripNonWhitespaceControlChars(t.text).trim())),
  ));
  if (exact) return { prompt: exact, boundBody: candidate };

  const normFull = selectUnambiguousPrefixMatch(unbound.filter(p =>
    promptMatchTargets(p).some(t => t.normText.length > 0 && norm === t.normText),
  ));
  if (normFull) return { prompt: normFull, boundBody: candidate };

  const companion = selectUnambiguousPrefixMatch(unbound.filter(p =>
    promptMatchTargets(p).some(t => t.normText.length > 0 && hasContextCompanionRelation(t.text, candidate)),
  ));
  if (companion) return { prompt: companion, boundBody: candidate };

  const slashEchoMatches = unbound.filter(p =>
    matchesTargetOrCompanionWithSlashEcho(candidate, norm, promptMatchTargets(p), promptAllowedSlashTokens(p)),
  );
  const slashEchoWinner = selectUnambiguousPrefixMatch(slashEchoMatches);
  if (slashEchoWinner) return { prompt: slashEchoWinner, boundBody: candidate };

  if (!TRUNCATION_SUFFIX_RE.test(trimmed)) return undefined;
  const strippedRow = collapseWhitespace(trimmed.replace(TRUNCATION_SUFFIX_RE, ''));
  if (!strippedRow) return undefined;
  const prefixMatches = unbound.filter(p =>
    promptMatchTargets(p).some(t =>
      matchesTruncatedEnvelopePrefix(strippedRow, t.normText)
      || (t.tagCount === 0 && matchesTruncatedPlainPrefix(strippedRow, t.normText)),
    ),
  );
  const winner = selectUnambiguousPrefixMatch(prefixMatches);
  return winner ? { prompt: winner, boundBody: candidate } : undefined;
}

function matchMiddleTruncatedAskAnswer<T extends MatchablePrompt>(
  prefix: string,
  suffix: string,
  unbound: T[],
): Array<{ prompt: T; boundBody: string }> {
  const normPrefix = collapseWhitespace(prefix);
  const normSuffix = collapseWhitespace(suffix);
  if (normPrefix.length < PREFIX_MIN_LENGTH || normSuffix.length === 0) return [];
  const matches = unbound.filter(p => {
    const allowedSlashTokens = promptAllowedSlashTokens(p);
    return promptMatchTargets(p).some(t =>
      t.normText.length > 0
      && matchesMiddleTruncatedTarget(t.text, t.normText, normPrefix, normSuffix, allowedSlashTokens),
    );
  });
  const winner = selectUnambiguousPrefixMatch(matches);
  return winner ? [{ prompt: winner, boundBody: `${prefix}\n...\n${suffix}` }] : [];
}

export function matchAskQuestionAnswerPayload<T extends MatchablePrompt>(
  payload: AgyInteractiveAnswerPayload,
  unbound: T[],
): Array<{ prompt: T; boundBody: string }> {
  if (unbound.length === 0) return [];
  if (payload.middleTruncated) {
    return payload.prefix && payload.suffix
      ? matchMiddleTruncatedAskAnswer(payload.prefix, payload.suffix, unbound)
      : [];
  }
  const seen = new Set<string>();
  const remaining = new Set(unbound);
  const matched: Array<{ prompt: T; boundBody: string }> = [];
  for (const section of payload.sections) {
    if (seen.has(section)) continue;
    seen.add(section);
    const candidates = [...remaining];
    if (candidates.length === 0) break;
    let hit = matchAskQuestionAnswerCandidate(section, candidates);
    if (!hit) {
      const tailMatch = ASK_QUESTION_ANSWER_TAIL_RE.exec(section);
      if (tailMatch?.[1]) {
        hit = matchAskQuestionAnswerCandidate(tailMatch[1], candidates);
      }
    }
    if (!hit) {
      const stripped = stripLeadingAdvisoryPreamble(section);
      if (stripped) {
        hit = matchAskQuestionAnswerCandidate(stripped, candidates);
      }
    }
    if (!hit) continue;
    remaining.delete(hit.prompt);
    matched.push(hit);
  }
  return matched;
}
