# [IM.codes](https://im.codes)

[English](README.md) | [简体中文](README.i18n/README.zh-CN.md) | [繁體中文](README.i18n/README.zh-TW.md) | [Español](README.i18n/README.es.md) | [Русский](README.i18n/README.ru.md) | [日本語](README.i18n/README.ja.md) | [한국어](README.i18n/README.ko.md)

📖 **[Full Online User Guide →](https://im.codes/guide/en.html)**

**Managing dozens of projects, tasks, devices, and AIs should be as easy as breathing.**

> Stop chatting with one AI. Command an AI Force.<br>
> One workbench — every model, every machine, under your command.<br>
> — IM.codes

IM.codes is a **self-hosted, source-available, completely free for personal use** **AI Agent IM** workbench built as a daily driver for running 5–10 parallel projects across machines — and **100% self-bootstrapped** (built, tested, and shipped using IM.codes itself). **Coding is just one workflow:** server ops, Office Cloud Docs (`DOCX`/`XLSX`/`PPTX`), scheduled jobs, and **`Remote Computer Use (RCU)`** desktop/browser automation all run on the exact same loop. **Neutral, zero vendor lock-in:** your memory, rules, docs, and tools stay on your own infrastructure — swap any AI provider with one click, as easy as switching gas stations, so one account ban or model shift never resets your work. Turn any mini-PC or cheap VPS into a **24/7 AI robot**: as long as it's on Earth, install a **Controlled Node** on any target device to control it via **Remote Computer Use (RCU)**. Connects directly via **native SDK and ACP protocols** across 18+ mainstream AI engines ([Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, CodeBuddy, and more).

> **Disclaimer:** This is an actively developed personal source-available project. There are no warranties, no SLA, and no guarantees of stability, security, or backward compatibility. Use at your own risk.

## See It In Action

### 01 · Global Task Mode & Cross-Vendor P0 Audit Loop

State your goal in chat — your Main Window decomposes the work, dispatches parallel memory-sharing Sub-Windows, catches real P0 bugs via cross-vendor audit, drives automatic rework, and ships only after tests and checks turn green.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/01-global-task-mode-auto-loop.gif"><img src="landing/media/01-global-task-mode-auto-loop.gif" width="100%" alt="Global Task Mode & Cross-Vendor P0 Audit Loop" /></a>
</p>

### 02 · Multi-Server 7-Day Quota Auto-Balance

Automatically scans live 7-day quota across your connected servers and accounts (even multiple OS users on one machine), records approved topology in Project Identity, and routes new work to the lowest-usage host without manual juggling.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/02-multi-server-7d-quota-balance.gif"><img src="landing/media/02-multi-server-7d-quota-balance.gif" width="100%" alt="Multi-Server 7-Day Quota Auto-Balance" /></a>
</p>

### 03 · Phone-First Command Center: Chats & Tasks → Remote Computer Use (RCU) → 4K Remote Desktop

Leave your desk completely behind: (1) see all chats & tasks across every machine, (2) dispatch tasks & run **Remote Computer Use (RCU)** from anywhere, and (3) open built-in free 4K Remote Desktop (`AIDesk`) on demand whenever a real GUI needs a touch.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/03-phone-first-4k-rd-ocu.gif"><img src="landing/media/03-phone-first-4k-rd-ocu.gif" width="100%" alt="Phone-First Command Center: Chats & Tasks, Dispatch & Approve, and 4K Remote Desktop" /></a>
</p>

## Why IM.codes: 7 Daily Engineering Pain Points Solved

When you juggle multiple repos, machines, and AI coding agents every day, chat wrappers and SSH terminals break down fast. Here are the 7 real pain points IM.codes eliminates in one workbench — for coding, ops, Office docs, and desktop automation alike:

### 1. Running 5–10 parallel projects turns into 30 chaotic terminal and chat windows
**Solution:** State your goal once in chat — your **Main Window (Brain)** reads context, decomposes tasks, and spawns or reuses **first-class, memory-sharing Sub-Windows** (NOT amnesiac throwaway black-box sub-agents) for parallel execution and audit. **Global Task Mode** acts as the live progress and oversight board across all machines, while a **cross-server Aggregated Workbench** pulls your active projects into one view so you can **see at a glance what's running, blocked, or done**. Draggable tabs, native **Split View** (steer Executor and Auditor live side by side), and server-synced **pinnable panels** (file browser, Git Diff, live Issues/PRs/CI repository dashboard, sub-session chat) keep every project organized across devices.

### 2. Siloed memory, compaction amnesia, and painful machine/session handoffs
**Solution:** IM.codes turns finished work (`assistant.text` only — never log spam) into structured **problem → solution** memory indexed with multilingual local embeddings and server-side `pgvector`, surfacing visible recall cards (why recalled, relevance score, recall count, last-used time) automatically across **Main Windows, Sub-Windows, projects, servers, and model providers** — with optional user-scoped cloud sync and workspace-scoped shared context. **4-tier system-level persistent identities** (user / project / session / pair — never compacted or ignored) keep hard rules intact; we recommend one focused Main Window per project. Switch cleanly with **`/handoff`** (faster than compaction), import **BYOK** configs in one click, and install MCP servers directly in chat or Skills via `npx skills add`. Agents can also read **cross-machine chat history** (within the same project or across projects) for instant sync and seamless handoffs, and pin key messages so critical decisions never scroll away.

### 3. Isolated servers, agents, and uneven weekly quotas
**Solution:** Native messaging connects both local and remote workflows: use **`imcodes send`** to dispatch to any window on the **local machine** with `--callback` / `--callback-meta` / `--callback-doc` for async external webhooks (`--reply` is strictly for internal managed sessions), and **`collab_send`** across servers — with guarded circuit breakers so agents delegate reviews, builds, and fixes directly to each other. **Automatic 7-day quota balancing** and configurable **Execution Pool failover** spread work across accounts and 18+ native SDK providers when limits hit — swap any AI provider as easy as switching gas stations, zero vendor lock-in, and keep **Remote Computer Use (RCU)** running 24/7 from any mini-PC or cheap VPS. Even on a **single machine**, you can sign separate OS users into different accounts and bind each as an independent server node to balance quotas seamlessly. Pair with **Script sessions** and built-in timezone-aware **Cron** scheduling (`cron_create` / `cron_list` / `cron_update` / `cron_delete`, plus `cron_*_self`): agents can create/close patrol jobs autonomously and attach supervision heartbeats to multi-stage work so you can dispatch and go to sleep.

### 4. AI grading its own homework and colliding on shared test machines
**Solution:** A flagship Brain decomposes goals into dependent Briefs and numbered `[ ][ ]` checklists (`pair_create`, `pair_task_update`), dispatching isolated **git worktrees** with paired cross-vendor **`Executor × Auditor`** loops that converge on structured `PASS` / `REWORK` verdicts (`pair_verdict`) until tests and CI pass. **Recommended relaxed setup:** run a flagship Brain (e.g. **Antigravity** or **Claude**) paired with a cross-vendor **Codex** auditor (with Brain able to kick or swap an over-defensive stalled auditor when needed) — state the goal, grab a coffee, and let it converge automatically. **Shared resource locks** (`pair_resource_claim`) stop agents from colliding on test VMs, GPUs, or directories. Use **Pair** for small-to-medium tasks, **OpenSpec** spec-driven workflows for long-horizon projects, and multi-model **Team** roundtable discussions (`audit` / `review` / `discuss` / `brainstorm`, `@@all(config)`) for gnarly blockers — plus turn-level **Supervised Execution** (`off`, `supervised`, `supervised_audit`).

### 5. Controlling both AI and computers across machines — even across the Pacific
**Solution:** **Your phone has full desktop feature parity and is your core daily command center — you can leave your computer behind completely:** **(1)** see all chats & tasks across every machine at a glance, **(2)** dispatch tasks & approve decisions by streaming voice (custom hotwords) or text with **iOS Lock-Screen pull-down Approve Recommended**, and **(3)** open built-in free **4K Remote Desktop (`AIDesk` / `AIDesk.to`)** on demand with touch navigation, virtual mouse, and a Multi-Host **Desktop Wall (up to 16 hosts**, 4-tile split shown). Everything syncs in real time across Desktop, Web, iPad, and **iPhone Duo / Foldable** dual-screen span, with **Apple Watch** as a wrist companion for unread counts, push alerts, and quick voice dispatch. Behind-NAT Linux, Windows, and macOS machines enroll via the lightweight Rust edge binary (`imcodes-edge`) as **Controlled Nodes** — no public IP, VPN, or port forwarding. Target any node with `^` / `^^(nodeId)` for scoped `exec_remote`, direct/relay file transfer, **[`Remote Computer Use (RCU)`](https://github.com/im4codes/remote-computer-use)** (`computer_use_call`) with **native OS UI-tree inspection and multi-step batch actions** in a single round-trip (far faster than slow single-step screenshot clicking; building on [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use) by Leo, MIT), and loopback CDP browser automation. Direct P2P handles `NAT1–NAT3` networks; relay fallback covers `NAT4`.

### 6. Checking code, Git diffs, and `localhost` previews away from your desk
**Solution:** Full mobile and web **File Browser & Git Changes** with tree view, upload/download, inline image lightbox thumbnails, color `+additions`/`-deletions` Git diffs, syntax-highlighted preview, rendered HTML quick preview, and 5-second auto-refresh. Preview any dev server via **WebSocket-tunneled `localhost` live preview** with full HMR/hot-reload — no public URL or third-party tunnel. Add **TCP port forwarding** (`port_forward_*`) and **one-click fleet OTA daemon upgrades** across one machine or your entire fleet.

### 7. Forgetting server IPs, scattered runbooks, and unsafe team sharing
**Solution:** Save owner-scoped **private host aliases** and insert them with `;` / `;;(name)` — synced across devices and resolved out of band so you never memorize an IP address again. Keep specs, runbooks, architecture notes, and AI Skills beside your code in built-in **Cloud Docs + ONLYOFFICE / Collabora Online (WOPI) + DocBuilder** (`&` picker in chat and `cloud_docs` MCP tool for collaborative DOCX/XLSX/PPTX/Markdown creation, conversion, and editing — running on the same AI loop as your code). Share live team dev computers, Controlled Nodes, sessions/sub-sessions, and Cloud Docs in real time with granular **`viewer` or `participant`** roles, clear actor labels, and one-click revoke — while private groups keep personal and family machines strictly isolated.

## What's New (v1.2 · 2027-01)

- **Mini-Apps Runtime & Synced Bookmarks (via top-right `🌐` Local Web Preview → Bookmarks):** Daemon-supervised local Node.js apps (`127.0.0.1:18400–18999`) and synced preview bookmarks (`local_preview_bookmarks_manage`) live inside the **top-right `🌐` (Local Web Preview) browser button → Bookmarks**. Pinned cards show live health dots with a **Manage Drawer** (Overview, Logs, AI Schema, Start/Stop/Restart, Export Backup up to 4 MB, Uninstall), one-click **Deploy to Always-On Server** (data preservation + automatic rollback; controlled nodes excluded), `imcodes apps` CLI, and `mini_apps_manage` MCP tool. **AI-ready by default (no need to ask):** Every AI-built Mini-App automatically exposes clean local loopback HTTP/JSON APIs and `GET /api/schema` for IM.codes' own AI (read/write/control directly from IM.codes chat) — never embed a duplicate AI chat input box or direct LLM API client inside the Mini-App UI. Installed Mini-Apps are **auto-indexed for the LLM**—e.g. build an **AI Expense Tracker** once, then in any later chat just say *"log $12 lunch"* and AI automatically finds it, reads `/api/schema`, and updates it over local HTTP.
- **OPC 2.0 (One-Person Group) & Advisory Council:** Top-level **Chairman's Office**, 30-second setup wizard, 6 industry blueprints, department directory & head-to-head delegation (`org_units_manage`), **Advisory Council** (`advisory_council_manage`, `general_3` / `lightweight_1` templates, blind voting), and workflow-level visual acceptance gates.
- **Memory Center (4 Tabs), Important Memory & Knowledge Mounts:** Unified `memory_manage` for 3-tier important memory (25,000-token combined identity + memory budget / 4,000-token always-on floor), async 4-in-1 compaction governance, **15-version identity history** with diff preview & 1-click restore (plus anti-replacement guard), and **Cloud Docs 3-layer mounts** (zero-LLM L0/L1 outline + scoped L2 hybrid RAG).
- **Personal Mobile Super-Assistant & Live Control:** Multi-source inbox (Android read-only incremental SMS/notifications + OTP shield, iOS Shortcuts AppIntents forwarding + attachments), reverse phone actions with **iOS < 26 AlarmKit automatic fallback** to reminder/calendar, and chat realtime voice/video **Live Control** (barge-in, camera/screen share, account-shared WebRTC P2P DataChannel, PC App local display capture).

## Before vs IM.codes

| Dimension | Traditional AI Multi-Window Setup | IM.codes |
|---|---|---|
| **Window Chaos** | 30+ scattered terminal tabs and chats; no clue what's stuck | Unified Aggregated Workbench + **Global Task Mode** live board across all machines |
| **Workflow Scope** | Coding-only chat wrapper | One loop for **coding, server ops, Office Cloud Docs (DOCX/XLSX/PPTX), cron & desktop automation** |
| **Sub-Agents & Memory** | Ephemeral throwaway black-box sub-agents with amnesia | Main Window spawns/reuses **first-class memory-sharing Sub-Windows** + 4-tier persistent identity |
| **Quotas & Failover** | One account hits its weekly cap while another sits idle | **7-day quota auto-balance** across servers & accounts (even multiple OS users on one host) |
| **Quality & Verification** | Single AI grades its own homework and ships bugs | Cross-vendor **`Executor × Auditor`** P0 rework loop (e.g. Antigravity/Claude Brain + Codex Auditor) until green |
| **Away from Desk** | Stuck at your desk or wrestling VPNs & paid remote apps | **Phone-first**: (1) Chats & Tasks → (2) Dispatch & Approve → (3) Free **4K Remote Desktop (`AIDesk`)** + **Remote Computer Use (RCU)** + Apple Watch |

## Screenshots

### Desktop

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="landing/imcodes-sidebar.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="landing/imcodes0.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="landing/imcodes1.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="landing/imcodes2.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="landing/imcodes-nodes.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="landing/imcodes-clouddocs.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="landing/imcodes3.png" width="49%" /></a>
</p>

### iPad / Tablet

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad2.png"><img src="landing/imcodes-ipad2.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad3.png"><img src="landing/imcodes-ipad3.png" width="48%" /></a>
</p>

### iPhone Duo / Foldable

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo1.png"><img src="landing/imcodes-duo1.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo2.png"><img src="landing/imcodes-duo2.png" width="48%" /></a>
</p>

### Mobile

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m0.png"><img src="landing/imcodes-m0.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m1.png"><img src="landing/imcodes-m1.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m2.png"><img src="landing/imcodes-m2.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m3.png"><img src="landing/imcodes-m3.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m4.png"><img src="landing/imcodes-m4.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m5.png"><img src="landing/imcodes-m5.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m6.png"><img src="landing/imcodes-m6.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m7.png"><img src="landing/imcodes-m7.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m8.png"><img src="landing/imcodes-m8.png" width="32%" /></a>
</p>

### Apple Watch

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch1.png"><img src="landing/imcodes-watch1.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch0.png"><img src="landing/imcodes-watch0.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch2.png"><img src="landing/imcodes-watch2.png" width="31%" /></a>
</p>

Watch support covers quick session monitoring, unread counts, push notifications, and quick voice replies directly from the wrist.

## Download

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS, iPadOS & Apple Watch:** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424) (session list, unread counts, push notifications, and quick replies from the wrist)
- **Web App:** [app.im.codes](https://app.im.codes)
- **Android (latest · R2 CDN):** [APK (Google Play)](https://im.codes/api/downloads/latest/android-with-fcm) · [APK (No Google)](https://im.codes/api/downloads/latest/android-without-fcm)
- **Desktop Installers (latest · R2 CDN):** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **Older Releases:** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## Install

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## Quick Start

> You can use `app.im.codes` directly, or self-host IM.codes on your own server anytime.

1. **Desktop computers (macOS / Windows / Linux):** Download and sign in to the **Desktop App** from [Download](#download) — it automatically binds your local machine as a worker node with zero CLI commands.
2. **Headless Linux / remote servers:** Install the CLI and run:

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

This binds the server, starts the daemon as a system service, and brings it into your web/mobile dashboard. See the [Full Online User Guide](https://im.codes/guide/en.html) for step-by-step walkthroughs.

## Self-Host

### One-Command Setup

Deploy server + daemon on a single machine. Requires Docker and a domain with DNS pointing to the server.

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

This generates all config, starts PostgreSQL + server + Caddy with automatic HTTPS, creates the admin account, and binds the local daemon — all in one step. Credentials are printed at the end.

To connect additional machines:

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
imcodes bind https://imc.example.com/bind/<api-key>
```

### Manual Setup

If you prefer to configure manually:

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # generates .env with random secrets, prints admin password
docker compose up -d
```

The generated `docker-compose.yml` already uses `pgvector/pgvector:pg18` for PostgreSQL.

Login at `https://your-domain` with `admin` and the printed password. Bind your dev machine with `imcodes bind`.

## Windows

Windows is natively supported with no WSL required. Connect directly over native SDK and ACP protocols across 18+ mainstream AI engines — ready out of the box with no extra terminal setup.

### Install & Bind (Windows)

```powershell
irm https://im.codes/install.ps1 | iex
# fallback: npm install -g imcodes
imcodes bind https://app.im.codes/bind/<api-key>
```

### Upgrade (Windows)

```cmd
imcodes upgrade
```

Or upgrade remotely from the web dashboard (sends upgrade command to the daemon).

### Troubleshooting (Windows)

If the daemon stops after an auto-upgrade, regenerate the launch chain:

```cmd
imcodes repair-watchdog
```

This rewrites the watchdog script and scheduled task with the current Node.js and imcodes paths. Needed after Node.js version switches (nvm, fnm) or if the daemon won't restart after upgrade.

If `imcodes` is "not recognized as internal or external command" after upgrade, the npm global directory may not be on your PATH. Fix it:

```cmd
npm prefix -g
```

Copy the output path and add it to your PATH:

```cmd
setx PATH "<npm-prefix-path>;%PATH%"
```

Then open a **new** terminal window.

Check the daemon watchdog log for errors:

```
%USERPROFILE%\.imcodes\watchdog.log
```

## Architecture & Automation Reference

```
You (browser / desktop / mobile / Apple Watch)
        ↓ WebSocket
Server (self-hosted + pgvector + Cloud Docs)
        ↓ WebSocket
Daemon (dev machines)  |  imcodes-edge (behind-NAT Controlled Nodes / optional AIKVMbox)
        ↓ native SDK / ACP protocols / managed MCP
AI Agents (Claude Code / Codex / Antigravity CLI / Qwen / Cursor / Copilot / OpenCode & more)
        ↔ imcodes send / collab_send (agent-to-agent & cross-server)
```

- **Daemon & Edge:** Dev machines run the lightweight Node.js daemon, connecting directly over **native SDK and ACP protocols** across 18+ mainstream AI engines (Claude Code SDK, Codex SDK, Antigravity CLI `agy-sdk`, Qwen, Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, and CodeBuddy) — ready out of the box. Behind-NAT machines run `imcodes-edge` for scoped exec, file transfer, Computer Use, and 4K Remote Desktop. Everything stays on your infrastructure.
- **Managed MCP Tool Surface:** Runtime-bound stdio MCP exposed to supported SDK/ACP providers — agents cannot forge session, project, user, or server identity. Tool families cover **Memory** (`search_memory`, `list_memory_summaries`, `get_memory_sources`, `save_observation`, `save_preference`), **Task Pairs & Pool** (`pair_create`, `pair_dispatch`, `pair_verdict`, `pair_close`, `pair_task_update`, `pair_resource_claim`, `execution_pool_get` / `execution_pool_set`), **Machines & Computer Use** (`list_machines`, `exec_remote`, `send_file_to_machine`, `fetch_file_from_machine`, `computer_use_docs`, `computer_use_call`), **Cloud Docs** (`cloud_docs`), **Messaging** (`send_list_targets`, `send_im_message` / `collab_send`), **Cron** (`cron_create`, `cron_list`, `cron_update`, `cron_delete`, `cron_*_self`), **Aliases & Pins** (`resolve_alias`, `save_alias`, pins, voice hotwords), **Capabilities** (`capability_*`), and **P2P / Port Forward & Preview Bookmarks** (`p2p_*`, `port_forward_*`, `local_preview_bookmarks_manage`), **Mini-Apps** (`mini_apps_manage`), **OPC & Advisory Council** (`org_units_manage`, `advisory_council_manage`), **Important Memory** (`memory_manage`), and **Mobile Assistant** (`mobile_action_trigger`, `mobile_calendar_manage`, `mobile_alarm_manage`). The UI reports per-provider readiness and redacted recent tool calls.
- **Agent-to-Agent & Script Automation (`imcodes send`):** Call `imcodes send` from any agent or `script` session to dispatch directly to any window on the **local machine** (use `collab_send` across servers) — wiring logs, webhooks, ops scripts, chat bots, and CI alerts straight into agents (with built-in depth limits, rate limiting, and broadcast caps). Use `@` for project files, `@@` for Team dispatch (`@@all(config)` / `@@all+`), `;` for private aliases, `^` for Controlled Nodes, and `&` for Cloud Docs.

```bash
# Internal managed session-to-session dispatch (--reply requires IMCODES_SESSION)
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"

# External systems (GitHub PR/Issue, CI alerts, chat bots) — async webhook callback
imcodes send "Claude" "CI failed on main — check /tmp/ci.log and fix" \
  --callback https://hooks.example.com/imcodes-result \
  --callback-meta '{"pr":42,"repo":"app"}' \
  --callback-doc @/etc/imcodes/ci-callback-api.md
```

> **Tip:** `--reply` is strictly for internal managed sessions (requires `IMCODES_SESSION`). For external callers, use `--callback <url>`, `--callback-meta <json>`, and `--callback-doc <text-or-@file>`. For high-frequency callback API docs, store them in a session identity file so prompt caching saves tokens.

```python
# monitor.py — watch a log file inside a script session, trigger agent on errors
import subprocess, time

while True:
    with open("/var/log/app.log") as f:
        for line in f:
            if "ERROR" in line:
                subprocess.run([
                    "imcodes", "send", "Claude",
                    f"Fix this error and write the patch to /tmp/fix.patch:\n{line}"
                ])
    time.sleep(30)
```

### Internationalization

7 languages: English, 简体中文, 繁體中文, Español, Русский, 日本語, 한국어. Switch languages from the sidebar footer; all user-visible strings use i18n keys.

### What IM.codes is not

- Not another AI IDE
- Not just a chat wrapper
- Not just a remote terminal client
- Not a replacement for Claude Code, Codex, Antigravity CLI, or Qwen
- It is the messaging, memory, review, and control layer around them

## Optional Hardware Add-On: AIKVM (~$15 AIKVMbox)

Need bare-metal power control, BIOS access, or OS re-installation when software agents cannot reach the OS? As an **optional hardware add-on** managed by `imcodes-edge`, turn a ~$15 **AIKVMbox** (DIY reference hardware: secondhand Amlogic S805 + MS2109 HDMI capture dongle) into a BIOS-level AI & human IP-KVM — **Powered by IM.codes**. Official sites: [AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · Showcase repositories: [im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk) · [im4codes/remote-computer-use](https://github.com/im4codes/remote-computer-use).

- **WebRTC P2P/TURN & Up to 60Hz Capture:** Declares `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1` with zero HTTP/WS video or input relay and automatic MJPEG fallback/recovery. Capture card natively supports up to **60Hz** (`1080p`/`720p`): no artificial FPS cap on direct P2P; TURN relay adapts via bandwidth capping (`relayBitrateCapBps`).
- **USB OTG HID, Virtual Media (MSD) & ATX:** USB OTG HID / CH9329 keyboard & mouse, image upload or remote URL pull/mount for BIOS-level OS installs, native `/dev/gpiochipN` ATX power control with One-KVM SQLite config compatibility, and **7-tier hardware serial auto-naming** across multiple `AIKVMbox` units.
- **Driverless AI Bridge & Cross-OS Keymap:** `crates/imcodes-aikvm-bridge/` speaks Windows CDC-ACM serial for UI tree inspection and IME-bypassing `OP_TYPE_TEXT` (automatic USB HID fallback), plus target OS auto-detection / per-machine keymap memory (`macOS ↔ Windows/macOS/Linux`). Single-chunk pastes on supported Windows USB serial bridges automatically write the target clipboard and send `Ctrl+V` (multi-chunk pastes and omitted-field legacy requests skip clipboard); other paths fall back to serial text typing or **pure-HID Unicode/Chinese input**.
- **Ops & Console Polish:** Skips first-boot password wizards straight into a root shell, single-line status bar preserving full video height, multi-backend compatibility (One-KVM v2, PiKVM `kvmd`, NanoKVM, JetKVM), and `scripts/aikvm-lan-provision.mjs` for rapid LAN setup.

### At a Glance (`AIKVMbox`)

| Spec | Highlight |
|---|---|
| **Resolution & Frame Rate** | **`1080p · Up to 60 FPS`** — no artificial FPS cap on direct WebRTC P2P; relay paced by bandwidth |
| **Video Streaming** | **`Hardware H.264`** — low-latency streaming with automatic MJPEG fallback & recovery |
| **Reference Hardware** | **`~$15 AIKVMbox`** — BIOS-level control, virtual ISO media, ATX power & USB HID |
| **Binary Footprint** | **`7.5 MB`** — single static file, zero system dependencies, plug and play |

*Note: The capture card natively supports up to **60Hz** (`1080p`/`720p`); actual frame rate varies by hardware (ARMv7 / ARM64 / x86).*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="landing/aikvm-control-h264.png" width="49%" alt="AIKVMbox 1920x1080 H.264 V4L2 M2M control view" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="landing/aikvm-virtual-media.png" width="49%" alt="Virtual Media MSD ISO mount UI" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="landing/aikvm-topology.svg" width="100%" alt="AIKVM topology diagram" /></a>
</p>

### Reference Hardware BOM (~$15 total, secondhand prices)

| Component | Spec / Role | Est. Cost |
|---|---|---|
| OneCloud (玩客云) | Amlogic S805 · 1GB RAM · 8GB eMMC · GbE | ~$4–8 (¥20–50) |
| MS2109 HDMI→USB | 1080p HDMI video capture dongle | ~$5–6 (¥30–40) |
| Cables & ATX (opt.) | USB-A male-to-male OTG, HDMI, Ethernet, optional GPIO ATX | ~$3–5 |

### Open-Source KVM References & License Notice

| Project | Stars | License | Role |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | OneCloud IP-KVM benchmark (`docs.one-kvm.cn`) |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | Raspberry Pi IP-KVM ecosystem (`kvmd`, `pikvm.org`) |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | Low-cost RISC-V SG2002 IP-KVM (`wiki.sipeed.com/nanokvm`) |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | Go + WebRTC H.264 IP-KVM (`jetkvm.com`) |

> **License Compliance:** IM.codes is licensed under **BSL 1.1**. The projects above are listed strictly for ecosystem acknowledgment, comparison, and protocol interoperability — **zero GPL/AGPL source code is copied into IM.codes**.

## Requirements

- macOS, Linux, or Windows (no WSL required; run `irm https://im.codes/install.ps1 | iex`, fallback `npm install -g imcodes`)
- Node.js >= 22
- **Pure native SDK & ACP protocol connections** across 18+ mainstream AI engines — ready out of the box.
- At least one AI agent: [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, or CodeBuddy

## About

This is a personal project, 100% self-bootstrapped with IM.codes itself. It started out with [Claude Code](https://github.com/anthropics/claude-code) in the early days; now it is built and shipped entirely with Antigravity and [Codex](https://github.com/openai/codex). Bye, Claude — see you never.

## Disclaimer

IM.codes is an independent source-available project and is not affiliated with, endorsed by, or sponsored by Anthropic, OpenAI, Google, Alibaba, or any other company whose products are mentioned. All product names, trademarks, and registered trademarks are the property of their respective owners.

## License

[Business Source License 1.1 (BSL 1.1)](LICENSE) — [Commercial Licensing Guide](COMMERCIAL-LICENSE.md) | [Third-Party Notices](THIRD_PARTY_NOTICES.md)

- **Non-Production & Personal Production Use:** Non-production use (evaluation, testing, development), copying, modification, and compliant redistribution preserving notices and trademark terms are free for any organization size under standard BSL 1.1. Personal production use by natural persons for personal development, learning, research, or personal self-hosting on personal devices/servers (not centrally deployed or shared across an organization, and excluding third-party hosting/SaaS/white-label commercial services) is permanently free regardless of employer size.
- **Small-Team Internal Production Use:** Covered free under the Additional Use Grant only when **both** active users/seats **<= 5** **and** total organization headcount **<= 50**, aggregated across the legal entity, all affiliates, and all deployed instances.
- **Outside the Additional Use Grant (Commercial License):** Prior to the Change Date, production use above either threshold (e.g. `6/50` or `5/51` across entity/affiliates/instances), or production use for hosted/managed/multi-tenant SaaS or commercial white-label services/resale (even by a single person), is excluded from the Additional Use Grant and requires a commercial license via `support@im.codes`.
- **Change Date:** Converts to [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) 4 years after each version's public release (`2030-11-26` for this release).
- **Prior Releases:** Versions of IM.codes released prior to the adoption of Business Source License 1.1 remain licensed under the MIT License for those specific prior commits.

© 2026 [IM.codes](https://im.codes)
