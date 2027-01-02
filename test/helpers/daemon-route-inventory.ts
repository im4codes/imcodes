import ts from 'typescript';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { WORKER_SESSION_SNAPSHOT_ROUTE_SEGMENT } from '../../shared/worker-session-snapshot.js';
import { USAGE_INGEST_ROUTE_SUFFIX } from '../../shared/usage-analytics.js';
import { CONTROLLED_NODE_INSTALL_PAYLOAD_SUBPATH } from '../../shared/controlled-node-install.js';
import { R2_RELAY_API } from '../../shared/r2-relay.js';
import { CHANNEL_DAEMON_BOTS_SUBPATH } from '../../shared/channel-plugins.js';

const sharedSources = new Map<string, ts.SourceFile | null>();

export interface ApiPathUse { file: string; path: string; method?: string }
export function sourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? sourceFiles(`${root}/${entry.name}`)
    : entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [`${root}/${entry.name}`] : []);
}

const MINI_APPS_LOOPBACK_DEFAULT_PATHS: ReadonlyMap<string, string> = new Map([
  ['DEFAULT_HEALTH_PATH', '/api/health'],
  ['DEFAULT_SCHEMA_PATH', '/api/schema'],
]);

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function isSharedMiniAppsPath(path: string): boolean {
  return path.replace(/\\/g, '/').endsWith('/shared/mini-apps.ts');
}

function isMiniAppsTemplateFile(file: string): boolean {
  const normalized = file.replace(/\\/g, '/');
  return normalized === 'src/daemon/mini-apps/template.ts' || normalized.endsWith('/src/daemon/mini-apps/template.ts');
}

function isGeneratedMiniAppTemplateReturn(file: string, node: ts.TemplateExpression): boolean {
  if (!isMiniAppsTemplateFile(file)) return false;
  if (!node.parent || !ts.isReturnStatement(node.parent)) return false;
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) && p.name) {
      return p.name.text === 'buildStarterServerMjs' || p.name.text === 'buildStarterIndexHtml';
    }
  }
  return false;
}

/** AST scan (not grep): ignore comments; keep static suffixes around identifiers. */
export function scanApiPaths(file: string, text: string): ApiPathUse[] {
  if (!text.includes('/api/')) return [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const uses: ApiPathUse[] = [];
  function methodFor(node: ts.Node): string | undefined {
    for (let p = node.parent; p; p = p.parent) {
      if (!ts.isCallExpression(p)) continue;
      for (const argument of p.arguments) if (ts.isObjectLiteralExpression(argument)) {
        for (const property of argument.properties) if (ts.isPropertyAssignment(property)
          && property.name.getText(sf) === 'method' && ts.isStringLiteral(property.initializer)) return property.initializer.text;
      }
      if (/fetch|doFetch/i.test(p.expression.getText(sf))) return 'GET';
    }
    return undefined; // URL helper: its dynamic methods are exercised by client tests.
  }
  function visit(node: ts.Node): void {
    let value: string | undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) value = node.text;
    if (ts.isTemplateExpression(node)) {
      // Generated mini-app server.mjs / index.html source strings describe loopback
      // mini-app endpoints, not IM.codes server requests. Still scan interpolated
      // expressions so real server calls inside `${...}` cannot hide here.
      if (isGeneratedMiniAppTemplateReturn(file, node)) {
        for (const span of node.templateSpans) visit(span.expression);
        return;
      }
      value = node.head.text;
      for (const span of node.templateSpans) {
        const symbol = span.expression.getText(sf);
        const staticValue = symbol === 'WORKER_SESSION_SNAPSHOT_ROUTE_SEGMENT' ? WORKER_SESSION_SNAPSHOT_ROUTE_SEGMENT
          : symbol === 'USAGE_INGEST_ROUTE_SUFFIX' ? USAGE_INGEST_ROUTE_SUFFIX
            : symbol === 'CONTROLLED_NODE_INSTALL_PAYLOAD_SUBPATH' ? CONTROLLED_NODE_INSTALL_PAYLOAD_SUBPATH
              : symbol === 'R2_RELAY_API.ROOT' ? R2_RELAY_API.ROOT
                : symbol === 'R2_RELAY_API.UPLOADS' ? R2_RELAY_API.UPLOADS
                  : symbol === 'R2_RELAY_API.DOWNLOADS' ? R2_RELAY_API.DOWNLOADS
                    : symbol === 'CHANNEL_DAEMON_BOTS_SUBPATH' ? CHANNEL_DAEMON_BOTS_SUBPATH
                      : undefined;
        // A suffix helper can select several routes. Check its base here; the
        // real method+suffix combinations are checked by client flow tests.
        value += staticValue ?? (symbol === 'suffix' ? '' : ':param');
        value += span.literal.text;
      }
    }
    if (value?.includes('/api/')) {
      const at = value.indexOf('/api/');
      // An absolute third-party host is not the IM.codes server.
      if (!/^https?:\/\//.test(value)) uses.push({ file, path: value.slice(at).split('?')[0]!, method: methodFor(node) });
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return uses;
}

const defaultReadSource = (path: string): string => readFileSync(path, 'utf8');

/** Named shared path constants used by clients must not escape the scan. */
export function scanImportedApiPaths(
  file: string, text: string, readSource: (path: string) => string = defaultReadSource,
): ApiPathUse[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const uses: ApiPathUse[] = [];
  const useCache = readSource === defaultReadSource;
  for (const node of sf.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)
      || !node.moduleSpecifier.text.startsWith('.') || !node.moduleSpecifier.text.includes('/shared/') || !node.importClause?.namedBindings
      || !ts.isNamedImports(node.importClause.namedBindings)) continue;
    const target = resolve(dirname(file), node.moduleSpecifier.text.replace(/\.js$/, '.ts'));
    let shared: ts.SourceFile | null;
    if (useCache) {
      if (!sharedSources.has(target)) {
        const source = readSource(target);
        sharedSources.set(target, source.includes('/api/') ? ts.createSourceFile(target, source, ts.ScriptTarget.Latest, true) : null);
      }
      shared = sharedSources.get(target) ?? null;
    } else {
      const source = readSource(target);
      shared = source.includes('/api/') ? ts.createSourceFile(target, source, ts.ScriptTarget.Latest, true) : null;
    }
    if (!shared) continue;
    const names = new Set(node.importClause.namedBindings.elements.map((name) => (name.propertyName ?? name.name).text));
    for (const declaration of shared.statements) if (ts.isVariableStatement(declaration)) {
      for (const variable of declaration.declarationList.declarations) {
        const declName = variable.name.getText(shared);
        if (!names.has(declName) || !variable.initializer) continue;
        const unwrapped = unwrapExpression(variable.initializer);
        if (isSharedMiniAppsPath(target) && declName === 'MINI_APPS_LIMITS' && ts.isObjectLiteralExpression(unwrapped)) {
          for (const prop of unwrapped.properties) {
            if (
              ts.isPropertyAssignment(prop)
              && ts.isStringLiteral(prop.initializer)
              && MINI_APPS_LOOPBACK_DEFAULT_PATHS.get(prop.name.getText(shared)) === prop.initializer.text
            ) {
              continue;
            }
            const scanText = ts.isPropertyAssignment(prop) ? prop.initializer.getText(shared) : prop.getText(shared);
            for (const use of scanApiPaths(target, scanText)) uses.push({ ...use, file });
          }
          continue;
        }
        // These constants may be a route prefix; a route below it must exist.
        for (const use of scanApiPaths(target, variable.initializer.getText(shared))) uses.push({ ...use, file });
      }
    }
  }
  return uses;
}

/** Non-daemon credentials / third-party / local-panel URLs are explicit exceptions. */
export function isNonDaemonApiUse(use: ApiPathUse): boolean {
  const exceptions: Record<string, readonly string[]> = {
    'src/bind/bind-flow.ts': ['/api/bind/verify', '/api/bind/direct', '/api/bind/rebind'], // body proof / account API key
    'src/bind/bind-controlled-node.ts': ['/api/auth/user/me', '/api/machines', '/api/machines/host-link', '/api/machines/:param/remote-desktop-worker', '/api/machines/:param/upgrade', '/api/enroll/v2/ticket'], // account API key
    'src/node/local-daemon-control.ts': ['/api/bind/verify', '/api/bind/direct', '/api/bind/rebind'], // body proof / account API key
    'src/node/enrollment.ts': ['/api/enroll/v2/redeem', '/api/enroll/v2/direct', '/api/enroll/anonymous', '/api/qr-auth/poll', '/api/qr-auth/exchange'], // one-use enrollment ticket / authenticated direct desktop enroll / unauthenticated anonymous enroll & pollSecret-bound QR poll/exchange
    'src/node/remote-desktop-local-panel.ts': ['/api/auth/token-exchange'], // single-use desktop setup auth nonce exchange
    'src/daemon/remote-desktop-login-screen.ts': ['/api/enroll/v2/install-payload'], // enrollment ticket
    'src/daemon/server-link.ts': ['/api/server/:param/ws'], // WS handshake, not REST
    'src/node/runtime.ts': ['/api/server/:param/ws'], // controlled-node WS handshake
    'src/ops/verify-watch-sticky.ts': ['/api/server/:param/timeline/history', '/api/server/:param/session/send'], // operator CLI JWT
    'src/tracker/gitlab.ts': ['/api/v4'], // external GitLab API token
    'src/daemon/channels/plugins/mattermost.ts': ['/api/v4/websocket', '/api/v4/users/me', '/api/v4/files', '/api/v4/files/:param', '/api/v4/posts'], // external Mattermost server API
    'src/repo/detector.ts': ['/api/v3', '/api/v4'], // repository metadata, not a server call
    'src/agent/providers/codebuddy-streamable-http.ts': ['/api/v1/acp', '/api/v1/acp/connect'], // local loopback CodeBuddy CLI streamable-http ACP gateway, not IM.codes server
  };
  // Shared local node UI paths never leave loopback and carry no server token.
  if (use.path === '/api/state' || use.path === '/api/action' || use.path === '/api/daemon/logs') return use.file.startsWith('src/node/');
  // Caddy reverse-proxy matcher literals for ONLYOFFICE Document Server (/web-apps/apps/api/documents/...), not daemon REST calls.
  if (use.file === 'src/setup/templates.ts' && use.path.startsWith('/api/documents/')) return true;
  return exceptions[use.file]?.includes(use.path) ?? false;
}
