# AGENTS.md

This file provides guidance to AI coding agents when working with code in this repository.

## Commands

```bash
# Build, lint & typecheck
npm run build                              # daemon (src/ → dist/)
npm run typecheck                          # daemon typecheck only
npm run lint                               # eslint src/
npm run lint:no-sync-context-store         # guard against sync context-store calls
npm run lint:max-lines-ratchet             # hard-cap new files (1,500 prod / 2,000 test); warn on legacy growth (--strict to fail)
cd server && npm run typecheck             # server (stricter: noUnusedLocals, noImplicitReturns)
cd web && npx tsc --noEmit                 # web (stricter: noUnusedLocals)
cd apps/pc-app && npm run typecheck        # PC Electron shell

# Tests (vitest workspace + subprojects)
npm test                                   # all vitest workspace projects
npm run test:unit                          # daemon only (src/**/*.test.ts, test/**/*.test.ts, excludes e2e)
npm run test:server                        # server unit tests
npm run test:web                           # web unit tests (jsdom)
npm run test:e2e                           # e2e only (test/e2e/**/*.test.ts, requires tmux)
npm run test:integration                   # root integration suite
npm run test:coverage                      # coverage + threshold gate (daemon, web, server)
npx vitest run path/to/file.test.ts        # single file
cd server && npm test                      # server unit tests (from server/)
cd server && npm run test:integration      # server integration tests (testcontainers)
cd web && npm run test:browser             # Playwright browser correctness suite
cd apps/pc-app && npm test                 # PC app tests
cargo test --workspace                     # Rust edge crate (crates/imcodes-edge)

# Dev & Server
npm run dev                                # run daemon via tsx
cd server && npm run dev                   # run server via tsx
cd server && npm run migrate               # apply PostgreSQL migrations (built dist)
```

## Architecture

IM.codes is a specialized instant messenger for AI coding agents — a multi-tier system for remote terminal access, file browsing, multi-agent workflows, controlled nodes, and session management:

```
You (browser / Capacitor iOS & Android / PC App)
        ↓ WebSocket
Server (Node.js + Hono + PostgreSQL, self-hosted in server/)
        ↓ WebSocket
Daemon (Node.js CLI on user's machine, src/)  |  Controlled Node Edge (Rust, crates/imcodes-edge/)
        ↓ tmux / ConPTY / transport
AI Agents (Process drivers & 18 Transport providers — see shared/agent-types.ts)
        ↔ imcodes send (agent-to-agent)
```

### Daemon (`src/`)

Node.js process that manages AI agent sessions via tmux/ConPTY or SDK/transport streams. Entry point: `src/index.ts` (commander CLI).

- **Agent layer** (`src/agent/`): Two runtime backends — **process agents** run in tmux/ConPTY sessions, **transport agents** stream via SDK/network protocols.
  - Process drivers (`src/agent/drivers/`): `base.ts`, `claude-code.ts`, `codex.ts`, `opencode.ts`, `shell.ts` — each implements `AgentDriver` (launch/resume commands, status detection, output capture). `tmux.ts` wraps tmux (Linux/macOS); `conpty.ts` provides ConPTY (Windows).
  - Transport providers (`src/agent/providers/`): Event-driven `TransportProvider` implementations managed by `provider-registry.ts` and `transport-session-runtime.ts` (no terminal scraping).
  - Agent types: Canonical source is `shared/agent-types.ts` (re-exported by `src/agent/detect.ts`). `PROCESS_SESSION_AGENT_TYPES`: `'claude-code' | 'codex' | 'opencode' | 'shell' | 'script'`. `TRANSPORT_SESSION_AGENT_TYPES` (18 providers): `'agy-sdk' | 'claude-code-sdk' | 'claude-code-cli-sdk' | 'codex-sdk' | 'qoder-sdk' | 'copilot-sdk' | 'cursor-headless' | 'opencode-sdk' | 'grok-sdk' | 'kimi-sdk' | 'hermes-acp' | 'deepseek-harness' | 'pi' | 'muse-code-sdk' | 'codebuddy-cn' | 'codebuddy-international' | 'qwen' | 'openclaw'`. `REMOVED_SESSION_AGENT_TYPES`: `'gemini' | 'gemini-sdk'`.
  - `session-manager.ts` manages all sessions and auto-restart with loop prevention.
- **Daemon core** (`src/daemon/`): `transport-relay.ts` (provider callbacks → unified timeline events), `command-handler.ts`, `supervision-state-store.ts`, `memory-mcp-tools.ts`, `server-link.ts` (WS client to `/api/server/:id/ws`, credentials in `~/.imcodes/server.json`).
- **Routing & Storage**: `src/router/` (`message-router.ts`, `command-parser.ts`); `src/store/` (`session-store.ts`, `session-store-db.ts` — SQLite WAL at `~/.imcodes/sessions.sqlite`, snapshots `sessions.sqlite.bak.1-3`); plus `src/context/` (shared context), `src/node/` (controlled-node support), `src/capability/` (MCP/skill capability management), `src/repo/` (git/worktree helpers).

### Server (`server/`)

Self-hosted Node.js backend (Hono). Has its own `tsconfig.json` and `node_modules`.

- **Routes** (`server/src/routes/`): 60+ route modules including `server.ts` (WS upgrade + session management), `passkey-auth.ts` (WebAuthn), `push.ts` (APNs/FCM), `cron-api.ts`, `discussions.ts`, `file-transfer.ts`, `session-mgmt.ts`, `task-pairs.ts`, `global-tasks.ts`, `cloud-docs.ts`, `onlyoffice.ts`, `wopi.ts`, `machines.ts`, `machine-exec.ts`, `machine-computer-use.ts`, `remote-desktop-*.ts`, `port-forward.ts`, `collab.ts`, `team.ts`, `capabilities.ts`, `memory.ts`, `shared-context.ts`, `watch.ts`.
- **Core subsystems**: `WsBridge` (`server/src/ws/bridge.ts` — daemon WS auth, per-pod queuing, targeted binary PTY routing), `server/src/memory/`, `server/src/share/`, `server/src/security/`, `server/src/storage/`, PostgreSQL migrations in `server/src/db/migrations/`, and `server/src/util/logger.ts` (recursively redacts `/_token$/i`, `/_key$/i`, `/_secret$/i`).

### Web & Mobile (`web/`)

Preact + Vite web UI (`web/src/ws-client.ts` — WebSocket client with reconnect). Mobile apps (iOS/iPadOS/WatchOS and Android) are built from `web/` via Capacitor (`web/ios/`, `web/android/`, plus `web/plugins/streaming-speech/`) with biometric auth and APNs/FCM push notifications (there is no `mobile/` directory).

### Edge, Native & Desktop (`crates/`, `native/`, `apps/pc-app/`)

- **`crates/imcodes-edge/`**: Rust workspace (`Cargo.toml`) for the Controlled Node edge binary (WS client, remote exec, file transfer, terminal, port forwarding, computer use, remote desktop bridge/IPC, local panel, enrollment/upgrade).
- **`native/`**: Platform-native C++/ObjC++/Swift/C# components for macOS/Windows/Linux remote desktop, virtual display, and aidesk UI/host.
- **`apps/pc-app/`**: Electron desktop shell (`imcodes-pc-app`) with its own `package.json`, `tsconfig.json`, and `vitest.config.ts`.

### i18n Development (`web/`)

The web project uses `i18next` with `react-i18next` for internationalization.

- **Storage**: Locales are in `web/src/i18n/locales/*.json` using nested namespaces (e.g., `common`, `chat`, `session`) and `{{variable}}` interpolation.
- **Usage**: `const { t } = useTranslation();` → `t('namespace.key')` or `t('namespace.key_with_params', { name: 'value' })`.
- **Supported**: `en`, `zh-CN`, `zh-TW`, `es`, `ru`, `ja`, `ko`. Default is auto-detected from browser or `localStorage`.
- **MANDATORY**: All user-visible strings in `web/` MUST use `t()`. Never hardcode display text in any language. When adding new strings, update ALL 7 locale files.

## Key Conventions

- **FORBIDDEN — Never `git add` these directories:** `openspec/` and `docs/` are local-only planning/documentation directories. NEVER stage, commit, or push any file under `openspec/` or `docs/` to git. They are in `.gitignore` and must stay out of version control.
- Session names follow the pattern `deck_{project}_{role}` (e.g., `deck_myapp_brain`, `deck_myapp_w1`).
- Main sessions and sub-sessions are the same session model. Treat them as equally important in behavior, queueing, timeline semantics, edit/undo, and lifecycle handling. Differences should come only from parent/attachment relationship and presentation constraints, not from weaker semantics for sub-sessions.
- Agent types are defined canonically in `shared/agent-types.ts` (re-exported by `src/agent/detect.ts`) — `SessionAgentType` (`PROCESS_SESSION_AGENT_TYPES` + `TRANSPORT_SESSION_AGENT_TYPES`, with `REMOVED_SESSION_AGENT_TYPES` excluded).
- **Pod-sticky routing (MANDATORY for daemon-dependent requests)**: The server runs multiple replicas. Each daemon connects to ONE pod via WebSocket. The ingress routes any request that carries `serverId` (as a `?serverId=` query string OR as a `:serverId` URL-path parameter) to the pod holding that daemon's WS. Any endpoint that depends on the daemon (file transfer, session commands, Watch API, memory source resolution) **MUST** carry `serverId`. In-memory state (download tokens, WsBridge instances, terminal streams, pending RPCs) is per-pod — requests without serverId routing will hit a random pod and fail.
  - **Convention going forward — prefer `?serverId=` query string** for new routes. The ingress handles this generically: any route under `/api/...` that carries `?serverId=` is pod-sticky-routed without needing a dedicated path-style mount. Use `c.req.query('serverId')` server-side and treat its presence as the routing key. Path-style `/api/server/:serverId/...` mounts still work for existing routes (file-transfer, watch, cron, session-mgmt, etc.) — don't break them — but new routes should follow the query-string convention. Example: `GET /api/memory/sources?serverId=...&projectionId=...` lives under a flat `/api` mount and is automatically routed to the pod holding that daemon's WS.
- **MANDATORY — Transport command liveness contract:** Daemon command receipt and urgent-control delivery MUST preserve current dev behavior. The daemon MUST NOT intercept `/compact`; `/compact` is an ordinary SDK-native message and is forwarded unchanged to the transport provider. Provider adapters that expose a native compact RPC (for example Codex app-server `thread/compact/start`) MUST translate the raw `/compact` command at the SDK boundary instead of sending it as model text. Ordinary `session.send` ack is a daemon-receipt ack and MUST NOT wait for recall, live context bootstrap, memory lookup/enrichment, embedding, transport lock, pending relaunch, provider send-start, provider settlement, telemetry, or any background memory work. `/stop` and approval/feedback/control responses MUST use the priority path and MUST NOT be routed through or blocked by the ordinary send queue/locks.
- **MANDATORY — Web / iOS WKWebView render & animation isolation contract:** Never paper over WebView heat or root-layer repaints by stripping visible animations (no normal-state `animation: none`, visible `animation-play-state: paused`, or `steps()` throttling outside `prefers-reduced-motion`). High-frequency or periodic data (`daemon.stats`, online heartbeats, timers, streaming counters) MUST NOT be stored in `App()` root `useState`; route it through a fine-grained external store with leaf subscriptions, throttling, and referential stability. 1Hz/periodic text-updating leaves (such as `.daemon-local-clock`) MUST use `contain: strict`, font-relative explicit `width`/`height`, `font-variant-numeric: tabular-nums`, and `transform: translateZ(0)` to prevent parent flex relayout and root-layer repaints. Confine sweep/scan/orbit pseudo-elements inside tightly sized clipped compositor layers (no unbounded negative `inset`), keep closed drawers/overlays at `visibility: hidden`, and avoid unthrottled large-object `JSON.stringify` or high-frequency `elementFromPoint` forced layouts in hot paths. Any change touching these areas MUST pass `web/test/ios-webview-perf-guard.test.ts`.
- **MANDATORY — Mega-file shrink-only rule (gradual decoupling):** Do NOT append new features, modals, cards, command handlers, sub-protocols, MCP tool implementations, or large inline test suites directly into existing mega-files (`web/src/app.tsx`, `web/src/components/SessionControls.tsx`, `web/src/components/ChatView.tsx`, `web/src/styles.css`, `web/src/styles-light.css`, `src/daemon/command-handler.ts`, `server/src/ws/bridge.ts`, `crates/imcodes-edge/src/computer_use*`). Extract new subdomains into dedicated module/hook/store/CSS/test files and leave only thin wiring/registration in the host file. For Rust (`crates/imcodes-edge/`), place new or growing unit test suites in separate submodule files (`#[cfg(test)] mod tests;` or `#[path = "..."]`) rather than appending thousands of lines inline. Opportunistically extract touched legacy subdomains during normal feature/bug work; never do big-bang rewrites of stable low-churn files (such as `supervision-state-store.ts`). CI runs `npm run lint:max-lines-ratchet` to hard-block new files exceeding `1500` (production) / `2000` (test) lines and warn on growth of grandfathered files (`--strict` fails on legacy growth; `npm run lint:max-lines-ratchet:prune` tightens the baseline).
- Server secrets (`JWT_SIGNING_KEY`) are set via environment variables, never committed.
- E2E tests require tmux. They are auto-skipped when `SKIP_TMUX_TESTS=1` or inside a Claude Code session (`CLAUDECODE` env var set).
- **MANDATORY — Test session hygiene:** Any e2e/integration test that creates tmux sessions, main sessions, sub-sessions, or temporary projects/cwds **MUST** use naming/path patterns covered by `shared/test-session-guard.ts`. If a new test introduces a new naming family, you **MUST** update `shared/test-session-guard.ts` and its tests in the same change. Leaked test sessions must never persist to `~/.imcodes/sessions.sqlite`, must never be written to the server DB, and must be cleaned from live terminal backends on daemon startup.
- The server TypeScript project is stricter (`noUnusedLocals`, `noImplicitReturns`). Both daemon and server projects must compile cleanly.
- **Shared code between daemon, server, and web**: Use `shared/` directory (NOT `src/shared/`). Server tsconfig includes `../shared/**/*`. Import path from server: `../../../shared/foo.js`. Import path from daemon/test: `../../shared/foo.js`. Import path from web: `@shared/foo.js` (Vite alias configured in `web/vite.config.ts`). The `shared/` dir is copied into the Docker image by `server/Dockerfile` (`COPY shared/ ./shared/`). **NEVER** import across project boundaries with `../../../src/` paths — they break at runtime in Docker.
- **Web tsconfig is stricter** than daemon (`noUnusedLocals`). The Docker build runs `cd web && npm run build` which will fail on unused variables/imports that pass `npx tsc --noEmit` in daemon. Always run `cd web && npx tsc --noEmit` before pushing.
- **MANDATORY — ZERO TOLERANCE: No hardcoded strings for types, statuses, message names, cookie names, header names, or any value shared across daemon/server/web.** Before writing ANY string literal that represents a type, status, event name, cookie name, or protocol constant:
  1. **STOP and search** `shared/` for an existing constant: `grep -r "your_string" shared/`
  2. If it exists → import it. If it doesn't → create it in the appropriate `shared/*.ts` file first, then import.
  3. **NEVER** define the same string in two places. Not even with a comment saying "must match X". Import it.
  4. Import paths: server uses `../../../shared/foo.js`, daemon uses `../../shared/foo.js`, web uses `@shared/foo.js`.
  - Existing shared modules include `shared/agent-types.ts`, `shared/repo-types.ts`, `shared/p2p-status.ts`, `shared/p2p-modes.ts`, `shared/cookie-names.ts`.
  - **When adding a new constant**: add it to an existing shared module if it fits, or create a new `shared/<name>.ts` file.
- **MANDATORY: Never copy code. Always share and reuse.** If the same logic exists in daemon and server/web, extract it to `shared/`. If a utility function is needed in multiple files, create it once in `src/util/` or `shared/` and import it. Duplicate code is a bug factory.
