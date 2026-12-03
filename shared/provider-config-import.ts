import {
  getCcPresetEffectiveModel,
  inferCcPresetAuthType,
  inferCcPresetProtocol,
  normalizeCcPresetContextWindow,
  normalizeCcPresetInitMessage,
  normalizeCcPresetModelCatalogUrl,
  validateHttpHeaderEntry,
  type CcPreset,
  type CcPresetAuthType,
  type CcPresetModelInfo,
  type CcPresetProtocol,
  type CcPresetWireApi,
} from './cc-presets.js';

export interface ProviderConfigImportResult {
  sourceFormat: 'json' | 'codex_toml';
  name: string;
  protocol: CcPresetProtocol;
  authType: CcPresetAuthType;
  wireApi?: CcPresetWireApi;
  baseUrl: string;
  modelCatalogUrl?: string;
  apiKey: string;
  model: string;
  httpHeaders?: Record<string, string>;
  contextWindow?: number;
  initMessage?: string;
  customEnv?: Array<{ key: string; value: string }>;
  availableModels?: CcPresetModelInfo[];
  preset?: CcPreset;
}

const KNOWN_INLINE_ENV_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_MODEL',
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
  'CLAUDE_CODE_ATTRIBUTION_HEADER',
]);

function validateHttpUrl(rawUrl: string, fieldName: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error(`Missing ${fieldName} in provider config`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${fieldName} URL in provider config`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${fieldName} URL scheme in provider config`);
  }
  return trimmed;
}

function validateAndCollectHttpHeaders(
  raw: unknown,
  into: Record<string, string> = {},
): Record<string, string> {
  if (raw === undefined) return into;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid http_headers format: expected key-value table');
  }
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof rawVal !== 'string') {
      throw new Error(`Invalid HTTP header value type for "${rawKey.trim() || 'unknown'}"`);
    }
    const key = rawKey.trim();
    const err = validateHttpHeaderEntry(key, rawVal);
    if (err) throw new Error(err);
    const lower = key.toLowerCase();
    for (const existingKey of Object.keys(into)) {
      if (existingKey.toLowerCase() === lower) delete into[existingKey];
    }
    into[key] = rawVal.trim();
  }
  return into;
}

function parseJsonPresetImport(trimmed: string): ProviderConfigImportResult {
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(trimmed);
  } catch {
    throw new Error('Invalid JSON preset format');
  }
  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    throw new Error('Invalid preset JSON: expected a preset object');
  }
  const obj = parsedRaw as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name || !obj.env || typeof obj.env !== 'object' || Array.isArray(obj.env)) {
    throw new Error('Invalid preset JSON: missing name or env');
  }

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj.env as Record<string, unknown>)) {
    if (typeof v === 'string') env[k] = v;
  }

  let httpHeaders: Record<string, string> | undefined;
  if (obj.httpHeaders !== undefined) {
    const validated = validateAndCollectHttpHeaders(obj.httpHeaders);
    if (Object.keys(validated).length > 0) httpHeaders = validated;
  }

  let modelCatalogUrl: string | undefined;
  if (obj.modelCatalogUrl !== undefined) {
    if (typeof obj.modelCatalogUrl !== 'string') {
      throw new Error('Invalid modelCatalogUrl in preset JSON');
    }
    if (obj.modelCatalogUrl.trim()) {
      modelCatalogUrl = validateHttpUrl(obj.modelCatalogUrl, 'modelCatalogUrl');
    }
  }

  const wireApi: CcPresetWireApi | undefined = obj.wireApi === 'responses' || obj.wireApi === 'chat'
    ? obj.wireApi
    : undefined;
  const authTypeHint = obj.authType === 'openai' || obj.authType === 'anthropic' ? obj.authType : undefined;
  const preset: CcPreset = {
    name,
    env,
    ...(typeof obj.contextWindow === 'number' && Number.isFinite(obj.contextWindow) && obj.contextWindow > 0
      ? { contextWindow: obj.contextWindow }
      : {}),
    ...(typeof obj.initMessage === 'string' && normalizeCcPresetInitMessage(obj.initMessage)
      ? { initMessage: normalizeCcPresetInitMessage(obj.initMessage) }
      : {}),
    ...(obj.transportMode === 'qwen-compatible-api' || obj.transportMode === 'claude-cli-preset'
      ? { transportMode: obj.transportMode }
      : {}),
    ...(authTypeHint ? { authType: authTypeHint } : {}),
    ...(wireApi ? { wireApi } : {}),
    ...(httpHeaders ? { httpHeaders } : {}),
    ...(modelCatalogUrl ? { modelCatalogUrl } : {}),
    ...(Array.isArray(obj.availableModels)
      ? {
          availableModels: obj.availableModels
            .filter((item): item is CcPresetModelInfo => Boolean(item && typeof item === 'object' && typeof (item as CcPresetModelInfo).id === 'string' && (item as CcPresetModelInfo).id.trim()))
            .map((item) => ({ id: item.id.trim(), ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}) })),
        }
      : {}),
    ...(typeof obj.defaultModel === 'string' && obj.defaultModel.trim() ? { defaultModel: obj.defaultModel.trim() } : {}),
  };

  const authType = inferCcPresetAuthType(preset);
  const protocol = inferCcPresetProtocol(preset);
  const model = getCcPresetEffectiveModel(preset) ?? '';
  const baseUrl = authType === 'openai'
    ? (env.OPENAI_BASE_URL ?? env.ANTHROPIC_BASE_URL ?? '').trim()
    : (env.ANTHROPIC_BASE_URL ?? env.OPENAI_BASE_URL ?? '').trim();
  const apiKey = authType === 'openai'
    ? (env.OPENAI_API_KEY ?? env.ANTHROPIC_API_KEY ?? env.ANTHROPIC_AUTH_TOKEN ?? '').trim()
    : (env.ANTHROPIC_API_KEY ?? env.ANTHROPIC_AUTH_TOKEN ?? env.OPENAI_API_KEY ?? '').trim();
  const customEnv = Object.entries(env)
    .filter(([k]) => !KNOWN_INLINE_ENV_KEYS.has(k))
    .map(([k, v]) => ({ key: k, value: v }));
  const contextWindow = normalizeCcPresetContextWindow(preset.contextWindow, model || undefined);

  return {
    sourceFormat: 'json',
    name,
    protocol,
    authType,
    ...(wireApi ? { wireApi } : {}),
    baseUrl,
    ...(modelCatalogUrl ? { modelCatalogUrl } : {}),
    apiKey,
    model,
    ...(httpHeaders ? { httpHeaders } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(preset.initMessage ? { initMessage: preset.initMessage } : {}),
    ...(customEnv.length > 0 ? { customEnv } : {}),
    ...(preset.availableModels?.length ? { availableModels: preset.availableModels } : {}),
    preset,
  };
}

interface TomlStatement {
  line: number;
  text: string;
}

function scanTomlStatements(source: string): TomlStatement[] {
  const normalized = source.replace(/\r\n?/g, '\n');
  const statements: TomlStatement[] = [];
  let current = '';
  let startLine = 1;
  let line = 1;
  let braceDepth = 0;
  let bracketDepth = 0;
  let quoteMode: null | '"' | "'" | '"""' | "'''" = null;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) {
      statements.push({ line: startLine, text: trimmed });
    }
    current = '';
  };

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    const next3 = normalized.slice(i, i + 3);

    if (!current.trim() && ch !== '\n') {
      startLine = line;
    }

    if (quoteMode) {
      if (quoteMode === '"""' || quoteMode === "'''") {
        if (next3 === quoteMode) {
          current += next3;
          i += 2;
          quoteMode = null;
          continue;
        }
        if (quoteMode === '"""' && ch === '\\' && i + 1 < normalized.length) {
          current += ch + normalized[i + 1]!;
          if (normalized[i + 1] === '\n') line += 1;
          i += 1;
          continue;
        }
        if (ch === '\n') line += 1;
        current += ch;
        continue;
      }

      if (quoteMode === '"' && ch === '\\' && i + 1 < normalized.length) {
        current += ch + normalized[i + 1]!;
        if (normalized[i + 1] === '\n') line += 1;
        i += 1;
        continue;
      }
      if (ch === '\n') {
        throw new Error(`Invalid TOML string at line ${line}`);
      }
      current += ch;
      if (ch === quoteMode) {
        quoteMode = null;
      }
      continue;
    }

    if (next3 === '"""' || next3 === "'''") {
      quoteMode = next3;
      current += next3;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteMode = ch;
      current += ch;
      continue;
    }
    if (ch === '#') {
      while (i < normalized.length && normalized[i] !== '\n') i += 1;
      if (braceDepth === 0 && bracketDepth === 0) {
        flush();
      } else if (i < normalized.length) {
        current += '\n';
      }
      if (i < normalized.length && normalized[i] === '\n') line += 1;
      continue;
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);

    if (ch === '\n') {
      line += 1;
      if (braceDepth === 0 && bracketDepth === 0) {
        flush();
        continue;
      }
    }
    current += ch;
  }

  if (quoteMode || braceDepth > 0 || bracketDepth > 0) {
    throw new Error(`Unterminated TOML block near line ${startLine}`);
  }
  flush();
  return statements;
}

function unescapeTomlBasicString(body: string, line: number): string {
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= body.length) throw new Error(`Invalid TOML escape at line ${line}`);
    const esc = body[i]!;
    if (esc === 'b') out += '\b';
    else if (esc === 't') out += '\t';
    else if (esc === 'n') out += '\n';
    else if (esc === 'f') out += '\f';
    else if (esc === 'r') out += '\r';
    else if (esc === '"' || esc === '\\') out += esc;
    else if (esc === 'u' && i + 4 < body.length) {
      const code = parseInt(body.slice(i + 1, i + 5), 16);
      if (Number.isNaN(code)) throw new Error(`Invalid TOML unicode escape at line ${line}`);
      out += String.fromCharCode(code);
      i += 4;
    } else if (esc === 'U' && i + 8 < body.length) {
      const code = parseInt(body.slice(i + 1, i + 9), 16);
      if (Number.isNaN(code)) throw new Error(`Invalid TOML unicode escape at line ${line}`);
      out += String.fromCodePoint(code);
      i += 8;
    } else if (esc === '\n') {
      while (i + 1 < body.length && (body[i + 1] === ' ' || body[i + 1] === '\t' || body[i + 1] === '\n')) {
        i += 1;
      }
    } else {
      out += esc;
    }
  }
  return out;
}

function parseTomlKeySegment(input: string, start: number, line: number): { key: string; next: number } {
  let i = start;
  while (i < input.length && /\s/.test(input[i]!)) i += 1;
  if (i >= input.length) throw new Error(`Expected TOML key at line ${line}`);
  const ch = input[i]!;
  if (ch === '"' || ch === "'") {
    const quote = ch;
    i += 1;
    let raw = '';
    while (i < input.length) {
      const c = input[i]!;
      if (quote === '"' && c === '\\' && i + 1 < input.length) {
        raw += c + input[i + 1]!;
        i += 2;
        continue;
      }
      if (c === quote) {
        return {
          key: quote === '"' ? unescapeTomlBasicString(raw, line) : raw,
          next: i + 1,
        };
      }
      raw += c;
      i += 1;
    }
    throw new Error(`Unterminated TOML quoted key at line ${line}`);
  }
  const startBare = i;
  while (i < input.length && /[A-Za-z0-9_-]/.test(input[i]!)) i += 1;
  if (i === startBare) {
    throw new Error(`Invalid TOML key at line ${line}`);
  }
  return { key: input.slice(startBare, i), next: i };
}

function parseTomlDottedPath(raw: string, line: number): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const { key, next } = parseTomlKeySegment(raw, i, line);
    parts.push(key);
    i = next;
    while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
    if (i >= raw.length) break;
    if (raw[i] !== '.') {
      throw new Error(`Invalid TOML section/key syntax at line ${line}`);
    }
    i += 1;
  }
  return parts;
}

interface TomlTable {
  [key: string]: TomlValue;
}
type TomlValue = string | boolean | number | TomlTable | TomlValue[];

function parseTomlValue(raw: string, line: number): TomlValue {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`Empty TOML value at line ${line}`);

  if (trimmed.startsWith('"""') && trimmed.endsWith('"""') && trimmed.length >= 6) {
    let body = trimmed.slice(3, -3);
    if (body.startsWith('\n')) body = body.slice(1);
    return unescapeTomlBasicString(body, line);
  }
  if (trimmed.startsWith("'''") && trimmed.endsWith("'''") && trimmed.length >= 6) {
    let body = trimmed.slice(3, -3);
    if (body.startsWith('\n')) body = body.slice(1);
    return body;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return unescapeTomlBasicString(trimmed.slice(1, -1), line);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^[+-]?\d[\d_]*(?:\.\d[\d_]*)?$/.test(trimmed)) {
    return Number(trimmed.replace(/_/g, ''));
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return parseTomlInlineTable(trimmed.slice(1, -1), line);
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return splitTopLevelCommaItems(trimmed.slice(1, -1), line).map((item) => parseTomlValue(item, line));
  }
  throw new Error(`Invalid TOML value syntax at line ${line}`);
}

function splitTopLevelCommaItems(body: string, line: number): string[] {
  const items: string[] = [];
  let current = '';
  let braceDepth = 0;
  let bracketDepth = 0;
  let quote: null | '"' | "'" = null;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < body.length) {
        current += ch + body[i + 1]!;
        i += 1;
        continue;
      }
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && braceDepth === 0 && bracketDepth === 0) {
      if (current.trim()) items.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote || braceDepth > 0 || bracketDepth > 0) {
    throw new Error(`Unterminated TOML inline container at line ${line}`);
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function findTopLevelEquals(stmt: string, line: number): number {
  let quote: null | '"' | "'" = null;
  for (let i = 0; i < stmt.length; i += 1) {
    const ch = stmt[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < stmt.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '=') return i;
  }
  throw new Error(`Invalid TOML statement at line ${line}`);
}

function parseTomlInlineTable(body: string, line: number): Record<string, TomlValue> {
  const table: Record<string, TomlValue> = {};
  for (const entry of splitTopLevelCommaItems(body, line)) {
    const eqIdx = findTopLevelEquals(entry, line);
    const keyPath = parseTomlDottedPath(entry.slice(0, eqIdx), line);
    if (keyPath.length !== 1) {
      throw new Error(`Unsupported nested key in inline table at line ${line}`);
    }
    table[keyPath[0]!] = parseTomlValue(entry.slice(eqIdx + 1), line);
  }
  return table;
}

interface TomlProviderSection {
  name?: string;
  baseUrl?: string;
  modelCatalogUrl?: string;
  wireApi?: string;
  apiKey?: string;
  model?: string;
  httpHeaders: Record<string, string>;
}

function resolveTomlProtocol(
  rawWireApi: string | undefined,
  baseUrl: string,
): { protocol: CcPresetProtocol; authType: CcPresetAuthType; wireApi?: CcPresetWireApi } {
  const normalized = rawWireApi?.trim().toLowerCase() ?? '';
  if (normalized === 'responses') {
    return { protocol: 'openai_responses', authType: 'openai', wireApi: 'responses' };
  }
  if (
    normalized === 'chat'
    || normalized === 'chat_completions'
    || normalized === 'chat-completions'
    || normalized === 'completions'
  ) {
    return { protocol: 'openai_compatible', authType: 'openai', wireApi: 'chat' };
  }
  if (normalized === 'anthropic' || normalized === 'messages') {
    return { protocol: 'anthropic', authType: 'anthropic' };
  }
  if (normalized) {
    throw new Error(`Unsupported wire_api "${normalized}" in TOML config`);
  }

  const pathname = new URL(baseUrl).pathname.replace(/\/+$/, '').toLowerCase();
  if (pathname.endsWith('/anthropic')) {
    return { protocol: 'anthropic', authType: 'anthropic' };
  }
  if (pathname.endsWith('/chat/completions')) {
    return { protocol: 'openai_compatible', authType: 'openai', wireApi: 'chat' };
  }
  return { protocol: 'openai_responses', authType: 'openai', wireApi: 'responses' };
}

function parseCodexTomlImport(rawText: string): ProviderConfigImportResult {
  const statements = scanTomlStatements(rawText);
  if (statements.length === 0) {
    throw new Error('Provider configuration input is empty');
  }

  let currentSection: string[] = [];
  let topModelProvider = '';
  let topModel = '';
  let topReviewModel = '';
  let topBaseUrl = '';
  let topModelCatalogUrl = '';
  let topWireApi: string | undefined;
  let topApiKey = '';
  const topHttpHeaders: Record<string, string> = {};
  const providers = new Map<string, TomlProviderSection>();

  const ensureProvider = (id: string): TomlProviderSection => {
    const existing = providers.get(id);
    if (existing) return existing;
    const created: TomlProviderSection = { httpHeaders: {} };
    providers.set(id, created);
    return created;
  };

  for (const stmt of statements) {
    if (stmt.text.startsWith('[[')) {
      if (!stmt.text.endsWith(']]')) {
        throw new Error(`Invalid TOML array-of-tables header at line ${stmt.line}`);
      }
      currentSection = parseTomlDottedPath(stmt.text.slice(2, -2), stmt.line);
      continue;
    }
    if (stmt.text.startsWith('[')) {
      if (!stmt.text.endsWith(']')) {
        throw new Error(`Invalid TOML section header at line ${stmt.line}`);
      }
      currentSection = parseTomlDottedPath(stmt.text.slice(1, -1), stmt.line);
      if (currentSection[0] === 'model_providers' && currentSection.length >= 2 && currentSection[1]) {
        ensureProvider(currentSection[1]);
      }
      continue;
    }

    const eqIdx = findTopLevelEquals(stmt.text, stmt.line);
    const keyPath = parseTomlDottedPath(stmt.text.slice(0, eqIdx), stmt.line);
    const value = parseTomlValue(stmt.text.slice(eqIdx + 1), stmt.line);
    const fullPath = [...currentSection, ...keyPath];

    if (fullPath.length === 1) {
      const k = fullPath[0]!;
      if (k === 'model_provider' && typeof value === 'string') topModelProvider = value.trim();
      else if (k === 'model' && typeof value === 'string') topModel = value.trim();
      else if (k === 'review_model' && typeof value === 'string') topReviewModel = value.trim();
      else if (k === 'base_url' && typeof value === 'string') topBaseUrl = value.trim();
      else if (k === 'model_catalog_url' && typeof value === 'string') topModelCatalogUrl = value.trim();
      else if (k === 'wire_api' && typeof value === 'string') topWireApi = value.trim();
      else if ((k === 'experimental_bearer_token' || k === 'api_key' || k === 'bearer_token') && typeof value === 'string') {
        topApiKey = value.trim();
      } else if (k === 'http_headers') {
        validateAndCollectHttpHeaders(value, topHttpHeaders);
      }
      continue;
    }

    if (fullPath[0] === 'http_headers' && fullPath.length === 2) {
      validateAndCollectHttpHeaders({ [fullPath[1]!]: value }, topHttpHeaders);
      continue;
    }

    if (fullPath[0] === 'model_providers' && fullPath.length >= 3) {
      const providerKey = fullPath[1]!;
      const section = ensureProvider(providerKey);
      const subKey = fullPath[2]!;
      if (fullPath.length === 3) {
        if (subKey === 'name' && typeof value === 'string') section.name = value.trim();
        else if (subKey === 'base_url' && typeof value === 'string') section.baseUrl = value.trim();
        else if (subKey === 'model_catalog_url' && typeof value === 'string') section.modelCatalogUrl = value.trim();
        else if (subKey === 'wire_api' && typeof value === 'string') section.wireApi = value.trim();
        else if ((subKey === 'experimental_bearer_token' || subKey === 'api_key' || subKey === 'bearer_token') && typeof value === 'string') {
          section.apiKey = value.trim();
        } else if (subKey === 'model' && typeof value === 'string') section.model = value.trim();
        else if (subKey === 'http_headers') {
          validateAndCollectHttpHeaders(value, section.httpHeaders);
        }
      } else if (fullPath.length === 4 && subKey === 'http_headers') {
        validateAndCollectHttpHeaders({ [fullPath[3]!]: value }, section.httpHeaders);
      }
    }
  }

  let selectedKey: string | undefined;
  let selectedProvider: TomlProviderSection | undefined;
  if (topModelProvider) {
    if (providers.has(topModelProvider)) {
      selectedKey = topModelProvider;
      selectedProvider = providers.get(topModelProvider);
    } else {
      const targetLower = topModelProvider.toLowerCase();
      for (const [key, entry] of providers.entries()) {
        if (key.toLowerCase() === targetLower || entry.name?.toLowerCase() === targetLower) {
          selectedKey = key;
          selectedProvider = entry;
          break;
        }
      }
      if (!selectedProvider && providers.size > 0) {
        throw new Error(`Model provider "${topModelProvider}" section not found in TOML`);
      }
    }
  } else if (providers.size > 0) {
    const first = providers.entries().next().value as [string, TomlProviderSection] | undefined;
    if (first) {
      [selectedKey, selectedProvider] = first;
    }
  }

  const rawBaseUrl = selectedProvider?.baseUrl || topBaseUrl;
  const baseUrl = validateHttpUrl(rawBaseUrl, 'base_url');
  const rawCatalogUrl = selectedProvider?.modelCatalogUrl || topModelCatalogUrl;
  const modelCatalogUrl = rawCatalogUrl
    ? normalizeCcPresetModelCatalogUrl(validateHttpUrl(rawCatalogUrl, 'model_catalog_url'))
    : undefined;

  const { protocol, authType, wireApi } = resolveTomlProtocol(
    selectedProvider?.wireApi ?? topWireApi,
    baseUrl,
  );
  const apiKey = selectedProvider?.apiKey || topApiKey;
  const model = topModel || selectedProvider?.model || topReviewModel || '';
  const mergedHeaders: Record<string, string> = { ...topHttpHeaders };
  if (selectedProvider) {
    validateAndCollectHttpHeaders(selectedProvider.httpHeaders, mergedHeaders);
  }
  const httpHeaders = Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined;
  const name = selectedProvider?.name || selectedKey || topModelProvider || new URL(baseUrl).hostname;

  return {
    sourceFormat: 'codex_toml',
    name,
    protocol,
    authType,
    ...(wireApi ? { wireApi } : {}),
    baseUrl,
    ...(modelCatalogUrl ? { modelCatalogUrl } : {}),
    apiKey,
    model,
    ...(httpHeaders ? { httpHeaders } : {}),
  };
}

export function parseProviderConfigImport(rawText: string): ProviderConfigImportResult {
  if (typeof rawText !== 'string') {
    throw new Error('Provider configuration input is empty');
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Provider configuration input is empty');
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    // Disambiguate TOML section headers `[model_providers.foo]` from JSON arrays `[{...}]`
    if (trimmed.startsWith('{') || /^\[\s*\{/.test(trimmed)) {
      return parseJsonPresetImport(trimmed);
    }
  }
  return parseCodexTomlImport(rawText);
}
