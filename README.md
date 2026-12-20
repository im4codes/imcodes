# [IM.codes](https://im.codes)

[English](README.md) | [简体中文](README.i18n/README.zh-CN.md) | [繁體中文](README.i18n/README.zh-TW.md) | [Español](README.i18n/README.es.md) | [Русский](README.i18n/README.ru.md) | [日本語](README.i18n/README.ja.md) | [한국어](README.i18n/README.ko.md)

**Self-hosted, source-available, zero-lock-in AI Force workbench: cross-vendor Task Pairs & Execution Pool, behind-NAT Controlled Nodes & Computer Use, built-in 4K Remote Desktop, Cloud Docs + ONLYOFFICE, and Real-Time Team Collaboration.**

> Stop chatting with one AI. Command an AI Force.<br>
> One workbench — every model, every machine, under your command.<br>
> — IM.codes

IM.codes unifies your AI agents, computers, and team documents in one real-time workbench. **Self-hosted, source-available ([BSL 1.1](#license)), and built with zero vendor lock-in** — your memory, code, docs, and tools stay in your own infrastructure, and you can mix or swap any AI model or provider freely ([Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [OpenClaw](https://openclaw.com), [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, CodeBuddy, and more).

> **Disclaimer:** This is an actively developed personal source-available project. There are no warranties, no SLA, and no guarantees of stability, security, or backward compatibility. Use at your own risk.

## Core Pillars Overview

| Pillar | What It Delivers |
|---|---|
| **Task Pairs & Cross-Vendor Execution Pool (`Pair`)** | Flagship Brain decomposes goals into dependent Briefs & checklists, dispatches isolated `Executor × Auditor` pairs in native Split View, eliminates single-model blind spots, and spreads usage across providers and switches within your configured Execution Pool when rate limits occur with structured `PASS` / `REWORK` convergence. |
| **Controlled Nodes & AI Computer Use (`OCU`)** | Turn behind-NAT Linux, Windows, and macOS machines into AI-operated nodes — no public IP, VPN, or port forwarding. Scoped `exec_remote`, direct/relay file transfers, and typed GUI/CDP browser automation via `computer_use_call` (`^^(nodeId)`). |
| **Built-in 4K Remote Desktop (`AIDesk`) × `AIKVM`** | Built directly into IM.codes with no separate add-on fees under your license. Open live 4K desktops across Windows, macOS, and Linux (Desktop Wall up to **16** hosts, 4-tile demo shown), and pair with [**AIKVM** (`~$15 AIKVMbox`)](#aikvm--bios-level-ip-kvm-15-aikvmbox) for BIOS-to-OS full-stack control. |
| **AIKVM (~$15 AIKVMbox IP-KVM)** | BIOS-level AI & human IP-KVM powered by `imcodes-edge` on ~$15 AIKVMbox hardware (reference: OneCloud + MS2109): `V4L2 M2M` H.264 + MJPEG fallback, Virtual Media (MSD), ATX GPIO, driverless CDC-ACM `imcodes-aikvm-bridge`, and multi-backend compatibility. Sites: [AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · Repos: [aikvm](https://github.com/im4codes/aikvm) · [aidesk](https://github.com/im4codes/aidesk). |
| **Cloud Docs & Collaborative Editing** | Built-in Cloud Docs + ONLYOFFICE + DocBuilder. Store specs, runbooks, and AI Skills, inject any doc straight into chat with `&`, and collaboratively create, convert, and edit DOCX/XLSX/PPTX/Markdown. |
| **Real-Time Team Collaboration** | Collaborate in real time on team dev computers, Controlled Nodes, live sessions/sub-sessions, and Cloud Docs per user or group (`viewer` or `participant`) with one-click revoke; private groups keep personal and family machines isolated. |
| **3-Screen & iPhone Duo Sync** | Seamless desktop, tablet, **iPhone Duo / Foldable** dual-screen span, mobile, and Apple Watch continuity with synced tabs, panels, and push notifications. |

## Screenshots

### Desktop

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="landing/imcodes-sidebar.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="landing/imcodes0.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="landing/imcodes1.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="landing/imcodes2.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="landing/imcodes-nodes.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="landing/imcodes-clouddocs.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="landing/imcodes3.png" width="24%" /></a>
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
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m0.png"><img src="landing/imcodes-m0.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m1.png"><img src="landing/imcodes-m1.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m2.png"><img src="landing/imcodes-m2.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m3.png"><img src="landing/imcodes-m3.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m4.png"><img src="landing/imcodes-m4.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m5.png"><img src="landing/imcodes-m5.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m6.png"><img src="landing/imcodes-m6.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m7.png"><img src="landing/imcodes-m7.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m8.png"><img src="landing/imcodes-m8.png" width="18%" /></a>
</p>

### Apple Watch

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch1.png"><img src="landing/imcodes-watch1.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch0.png"><img src="landing/imcodes-watch0.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch2.png"><img src="landing/imcodes-watch2.png" width="31%" /></a>
</p>

Watch support covers quick session monitoring, unread counts, push notifications, and quick replies directly from the wrist.

## Task Pairs & Cross-Vendor Execution Pool

Command multiple AI models as a disciplined engineering team rather than relying on one model in a single chat window.

- **Brain decomposition & dependency control.** A flagship Brain breaks requirements into dependent Briefs and numbered `[ ][ ]` checklists (`pair_create`, `pair_task_update`), dispatching work into isolated git worktrees or scoped task directories.
- **Cross-vendor Execution Pool.** Mix flagship and secondary tiers across providers (Claude Code, Codex, Antigravity CLI, Qwen, and more) so different models cross-check blind spots and spread usage across providers and switch within your configured Execution Pool when rate limits occur.
- **Native Split View (`Executor × Auditor`).** Watch the Executor implement and the independent Auditor verify side-by-side with live checklist ticks and structured `PASS` / `REWORK` convergence (`pair_verdict`).
- **Global Task Mode & zero lock-in.** Orchestrate multi-phase pipelines across servers and swap models or providers whenever you want.

## Controlled Nodes & Built-in 4K Remote Desktop (`AIDesk` × `AIKVM`)

Turn Linux, Windows, and macOS computers behind NAT into AI-operated nodes and human-accessible remote desktops — no public IP, no VPN, and no port forwarding. Pair **AIDesk** (OS-level 4K remote desktop) with **AIKVM** (`~$15 AIKVMbox`, right below) for unified BIOS-to-OS control and bare-metal recovery.

- **One AI Force, many machines.** Type `^` (or insert `^^(nodeId)`) to target enrolled nodes from any conversation. Agents run scoped `exec_remote` commands, transfer files directly or via relay, and automate desktop apps or CDP browsers via `computer_use_call` and [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use) (Leo, MIT).
- **Built-in 4K Remote Desktop.** Open live remote desktops across Windows, macOS, and Linux right from your browser or phone with touch navigation, virtual mouse, and display/quality controls.
- **Multi-Host Desktop Wall (up to 16 hosts).** Monitor and interact with up to 16 remote machines simultaneously on one screen (screenshots show a 4-tile split) — the human owner always stays in ultimate control.
- **Scoped and revocable.** Every node uses independent credentials, remains isolated from normal server/session lists, and can have execution or remote desktop access disabled or revoked in one click.

## AIKVM — BIOS-level IP-KVM (~$15 AIKVMbox)

Turn a ~$15 **AIKVMbox** (DIY reference hardware: secondhand Amlogic S805 + MS2109 HDMI capture dongle) into a BIOS-level AI & human IP-KVM node managed by `imcodes-edge` — **Powered by IM.codes**. Official sites: [AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · Showcase repositories: [im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk).

- **WebRTC P2P/TURN & Up to 60Hz Capture:** Declares `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1` with zero HTTP/WS video or input relay, reusing standard quality menus, FPS preferences, and `relayBitrateCapBps` throttling (with automatic MJPEG fallback and backoff recovery). Capture card natively supports up to **60Hz** (`1080p`/`720p`): no artificial FPS cap on direct P2P; TURN relay adapts via bandwidth capping.
- **USB OTG HID, Virtual Media (MSD) & ATX:** USB OTG HID / CH9329 keyboard & mouse, image upload or remote URL pull/mount for BIOS-level OS installs, native `/dev/gpiochipN` ATX power control with automatic One-KVM SQLite config compatibility, and **7-tier hardware serial auto-naming** to distinguish multiple `AIKVMbox` units.
- **Driverless AI Bridge & Cross-OS Keymap:** `crates/imcodes-aikvm-bridge/` speaks Windows CDC-ACM serial to expose UI tree inspection and IME-bypassing `OP_TYPE_TEXT` (automatic USB HID fallback), plus target OS auto-detection / manual per-machine memory aligning `macOS ↔ Windows/macOS/Linux` keymaps.
- **Ops & Console Polish:** Terminal skips first-boot password wizards straight into a root shell (read-only Armbian hook detection), fixed single-line status bar preserving full video height, multi-backend compatibility (One-KVM v2, PiKVM `kvmd`, NanoKVM, JetKVM), and `scripts/aikvm-lan-provision.mjs` for rapid LAN setup.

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

## Cloud Docs & Collaborative Editing

Keep specifications, runbooks, architecture notes, and AI Skills alongside your code in built-in Cloud Docs powered by ONLYOFFICE and DocBuilder.

- **Instant chat injection via `&` picker.** Type `&` in the composer to reference any Cloud Doc, or let SDK agents read, create, edit, convert, and share documents via the managed `cloud_docs` MCP tool.
- **ONLYOFFICE + DocBuilder.** Collaboratively edit DOCX, XLSX, PPTX, and Markdown directly in the workbench, convert formats, and share read/edit access across your team.

## Real-Time Team Collaboration (Computers, Servers & Desktops)

Work together in real time on dedicated team dev computers, Controlled Nodes, live coding tabs, sub-sessions, and Cloud Docs — like Remote Desktop and pair programming on the same project — without giving up control of your infrastructure.

- **Granular roles.** Grant `viewer` for read-only observation/review or `participant` when teammates should pair-program, send prompts, or operate authorized team dev machines. Collaborative messages carry clear actor labels.
- **One-click revoke & private groups.** Downgrade or revoke collaboration access anytime, and use private groups to keep personal or family machines strictly isolated from team collaboration workspaces.

## Download

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS, iPadOS & Apple Watch:** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424) (session list, unread counts, and quick replies from the wrist)
- **Web App:** [app.im.codes](https://app.im.codes)
- **Android (latest · R2 CDN):** [APK (Google Play)](https://im.codes/api/downloads/latest/android-with-fcm) · [APK (No Google)](https://im.codes/api/downloads/latest/android-without-fcm)
- **Desktop Installers (latest · R2 CDN):** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **Older Releases:** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## Why

When you leave your desk, most coding-agent workflows fall apart. The agent is still running in a terminal, but continuing the work usually means SSH, tmux attach, remote desktop hacks, or waiting until you're back at your laptop.

That reach problem is only one half of it. Complex coding-agent work also needs steadier judgment: a single model can fall into familiar patterns, miss issues, or produce unstable answers on hard tasks. Switching providers can help, but without shared context it can also lose the thread.

[IM.codes](https://im.codes) is built around both needs. It keeps sessions within reach from mobile or web: open the terminal, inspect files and git changes, preview localhost from another device, get notified when work finishes, invite another person into the same session or server, and keep multiple agents moving on your own infrastructure. It also pairs [Shared Agent Context & Memory](#shared-agent-context--memory) with [Multi-Agent Discussions & Cross-Provider Audit](#multi-agent-discussions--cross-provider-audit): durable recall comes from summarized completed work, while Team discussion is structured cross-model review before code lands. It does not make output perfect, but it reduces single-model blind spots and helps complex work converge with more review.

It is not another AI IDE or a generic remote terminal. It is the messaging, memory, and review layer around terminal-based coding agents.

## OpenSpec Auto Deliver

For OpenSpec-based changes, Auto Deliver turns a change folder into an end-to-end supervised delivery run: proposal/spec review, implementation, validation, Team audit, automatic module scoring, rework gates, and a visible final handoff.

- **One-click change pipeline.** Launch from an OpenSpec change on a transport-backed coding session. IM.codes resolves the owning session, locks the Team lane to prevent conflicting runs, reads `tasks.md`, and keeps a live run projection in the UI.
- **Spec audit before implementation.** Optional proposal/spec audit-repair uses the normal Team flow (default `audit>review>plan`) and reads an authoritative JSON result instead of trusting chat summaries.
- **Task-driven implementation loop.** The daemon sends focused implementation prompts back into the same session, works only on that OpenSpec change, tracks checked/unchecked tasks, and surfaces safe validation command candidates discovered from project manifests.
- **Automatic module scoring.** Every audit produces structured scores for `spec`, `tasks`, `implementation`, `tests`, and `risk`, with evidence and summaries visible in the run details instead of buried in chat text.
- **Implementation audit and rework gates.** The final scored verdict — `PASS`, `REWORK`, or `BLOCKED` — decides whether the run can pass, should repair while limits allow, or needs a human decision.
- **Presets for delivery depth.** `fast`, `standard`, `strict`, and `deep` tune spec-audit rounds, implementation-audit rounds, max implementation prompts, and elapsed-time limits.
- **Fail-closed and human-owned.** Auto Deliver asks for human input on invalid audit output, time/prompt limits, manual interference, incompatible Team state, or unreadable tasks. It does **not** stage, commit, or push code; the user stays the final release owner.

## Collaborative Coding

Collaborate in real time on a tab, sub-session, or dedicated team dev computer/server with teammates. Use `viewer` for read-only review or `participant` when a teammate should pair-program and send prompts into the authorized sessions. Collaborative messages carry clear actor labels, and access can be downgraded or revoked from the UI.

## Shared Agent Context & Memory

IM.codes continuously turns completed agent work into reusable memory and feeds that context back into future sessions.

- **Problem → solution memory, not log spam.** Only final `assistant.text` outputs are materialized. Streaming deltas, tool calls, and intermediate noise are excluded.
- **Personal memory with optional cloud sync.** Raw and processed memory always stay local; processed summaries can optionally sync to a user-scoped cloud pool shared across your devices.
- **Enterprise shared context.** Teams can publish reusable memory into workspace/project scopes, inspect it in the UI, query it, and see stats instead of treating context as hidden prompt text. This part is still under active development and has not been fully production-tested yet.
- **Multilingual recall.** Local semantic search and server-side pgvector recall use multilingual embeddings, so related fixes can be found across English, Chinese, Japanese, Korean, Spanish, Russian, and mixed-language repos.
- **Automatic injection where it matters.** Relevant past work is injected both per-message and at session startup, with timeline cards that show what was recalled, why, the relevance score, recall count, and last-used time.
- **User-visible inspection and control.** Shared Context UI separates raw events, processed summaries, cloud memory, and enterprise memory, with query, preview, archive/restore, and processing configuration controls.

## Managed MCP Tools

IM.codes exposes a daemon-managed stdio MCP server to supported SDK-backed providers. Agents get one runtime-scoped tool surface for memory, Task Pairs & Execution Pool orchestration, Controlled Nodes & Computer Use (OCU), Cloud Docs, agent-to-agent messaging, scheduled follow-ups, capabilities, private aliases, pins, voice hotwords, and P2P port forwarding — without raw auth tokens or ad hoc shell commands.

- **Memory recall, provenance & writes.** `search_memory` and `list_memory_summaries` search or browse the caller-bound memory namespace, and `get_memory_sources` expands relevant hits into provenance snippets; `save_observation` and `save_preference` persist facts, decisions, and explicit user preferences.
- **Task Pairs & Execution Pool.** `pair_create`, `pair_dispatch`, `pair_verdict`, `pair_close`, `pair_task_update`, and `execution_pool_get` / `execution_pool_set` coordinate dependent Executor × Auditor pairs across providers.
- **Controlled Nodes & AI Computer Use.** `list_machines`, `exec_remote`, `send_file_to_machine`, `fetch_file_from_machine`, `computer_use_docs`, and `computer_use_call` operate enrolled behind-NAT machines and desktop/browser automation safely.
- **Cloud Docs & collaborative workflows.** `cloud_docs` lets agents list, read, create, convert, edit, and share ONLYOFFICE / DocBuilder documents alongside private aliases (`resolve_alias`, `save_alias`), capability management (`capability_*`), message pins, voice hotwords, and P2P / port forwarding (`p2p_*`, `port_forward_*`).
- **Agent messaging & Cron scheduling.** `send_list_targets` and `send_im_message` (`send_message`) coordinate sibling sessions through the guarded `imcodes send` pipeline, while `cron_create`, `cron_list`, `cron_update`, and `cron_delete` (plus `cron_*_self`) manage scheduled follow-ups with target, expiration, and timezone support.
- **Runtime-bound identity, safety & visibility.** Tool calls are bound to the current IM.codes session, project, user, and server at runtime so agents cannot forge routing or namespace fields. The Shared Context UI reports MCP readiness per managed provider, tool-family gate state, degraded reasons, and redacted recent tool calls.

## Supervised Execution & Auto Audit

IM.codes can drive supported agent sessions turn by turn — a supervisor with your own instructions evaluates each completed turn at the idle boundary and decides to auto-continue, hand back, or trigger an audit loop, instead of you typing "continue" every round.

- **Per-session Auto modes.** Configure `off`, `supervised`, or `supervised_audit` per session instead of forcing one policy everywhere.
- **Completion checks at the idle boundary.** When a turn finishes, IM.codes can classify it as `complete`, `continue`, or `ask_human`, then dispatch the next continue prompt inside the same session.
- **Non-blocking resource telemetry.** Transient daemon memory or system pressure is recorded for diagnostics and does not block an otherwise valid supervision transition.
- **Fail-closed automation.** Auto supervision stays visible in the timeline/footer, uses structured decisions, and returns control to you on timeout, invalid output, or bad config instead of silently guessing.
- **Optional audit → rework loop.** In `supervised_audit`, a completed turn can automatically enter an audit pipeline and send a rework brief back into the same session before control returns.
- **Global defaults seed new sessions.** Set your default supervisor backend, model, and timeout once. New `supervised` / `supervised_audit` sessions snapshot them at enable time, and each session can still override backend/model/timeout and audit mode individually.
- **Two-layer custom supervision instructions.** Keep a global supervision persona alongside a per-session addition. By default the two are concatenated (`global`, blank line, then `session`); tick the session's **Override global** checkbox to ignore the global value for that one session. Unlike backend/model/timeout, the global value is re-read on every dispatch, so editing it takes effect on already-enabled sessions without a re-enable.
- **Built for real IM.codes workflows.** Auto supervision understands OpenSpec work, Team discussion/review flows, and `imcodes send`-style cross-agent coordination as valid agent actions, not immediate reasons to stop for a human.

## Features

### Private Aliases

Save owner-scoped reusable text snippets and insert them from the composer by typing `;` or selecting a `;;(name)` marker. The message keeps the marker visible while IM.codes resolves and delivers the value out of band. Agents can create, search, edit, and resolve aliases through managed MCP tools; bulk listings expose metadata only, so one call cannot dump every stored value into model context.

### Controlled Nodes

Enroll one or many computers, type `^` to choose a target (or insert `^^(name)` directly), and let authorized agents carry out work on the selected machine. Agents can run scoped commands, transfer individual files, and use typed Computer Use tools—making it practical to operate a fleet of computers directly from the same conversation. Execution remains owner-gated and revocable, every node receives independent credentials, and controlled nodes stay separate from normal server/session lists. Download links expire, but a downloaded installer can be kept and reused to enroll multiple machines.

### Built-in 4K Remote Desktop

Supported **Windows, macOS, and Linux** controlled nodes and servers provide live 4K remote desktop to authorized Owners and Participants directly in the browser and on mobile — including a Multi-Host Desktop Wall supporting up to 16 machines simultaneously (screenshots demonstrate a 4-tile split). Use Control or View mode, switch displays and resolution/quality, and collaborate with multiple authorized viewers or controllers when needed; on mobile, touch navigation and a virtual mouse make full desktop control practical from a phone or tablet.

Remote desktop automatically chooses the best available connection and falls back when a direct route is unavailable. Access remains permission-controlled and revocable at any time, and the human owner stays in ultimate control.

### Computer Use & Browser Automation

Supported SDK agents can control desktop apps through typed Computer Use tools. The cross-platform desktop-app path integrates [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use) by Leo ([iFurySt](https://github.com/iFurySt)), licensed under [MIT](https://github.com/iFurySt/open-codex-computer-use/blob/main/LICENSE); credit goes to that project for this integrated capability.

Browser automation is a separate IM.codes feature built directly on Chrome DevTools Protocol (CDP): agents can open, inspect, navigate, click, fill, and evaluate pages, returning structured text by default and an optional screenshot only when requested. The managed browser exposes a loopback-only CDP endpoint so local Python or Node scripts can attach to the same live instance for complex work without launching another browser.

### Remote Terminal

Full terminal access to your agent sessions from any browser — no SSH, no VPN, no port forwarding. Switch between raw terminal mode (the native CLI experience) and a structured chat view with parsed tool calls, thinking blocks, and streaming output. Real-time PTY streaming at 12fps with zero message limits.

### File Browser & Git Changes

Browse project files with a tree view. Upload files, images, and photos from any device — download files directly from the server. Changes tab shows git status with per-file `+additions`/`-deletions` line counts in color. Click a file to open a floating preview window with syntax highlighting, diff view, rendered HTML quick preview, and auto-refresh every 5s. Chat-rendered local file links get quick actions too: HTML files can open a safe rendered preview, and local image paths render inline thumbnails that expand in a floating lightbox. Pin the file browser to the sidebar — it follows the active tab's project directory automatically.

### Local Web Preview

Preview your local dev server from any device — phone, tablet, or remote browser — without deploying. The daemon proxies `localhost` traffic through a secure WebSocket tunnel to the server. HTML rewriting and a runtime patch handle URL remapping so links, fetch, and WebSocket connections just work. Supports HMR/hot-reload via WebSocket tunneling. No public URLs, no third-party tunnels — traffic stays within your IM.codes server.

### Mobile, Watch & Notifications

Full mobile support with biometric auth and push notifications. Shell sessions allow interactive keyboard input on mobile (SSH-like). Sub-session preview cards always show latest messages. Toast notifications navigate directly to the relevant session. Apple Watch support adds quick session monitoring, unread counts, and quick replies from the wrist.

### OpenSpec Auto Deliver

Run a spec-driven change through a structured delivery pipeline: proposal/spec audit, implementation prompts, manifest-aware validation hints, Team audit/rework, automatic module scores for spec/tasks/implementation/tests/risk, and a fail-closed handoff. The run bar shows progress across stages, task counts, audit rounds, evidence, and terminal reasons so the automation remains inspectable instead of becoming another hidden background agent.

### Collaborative Coding

Collaborate on a live session for pair programming, or invite teammates into a scoped dev computer/server workspace with viewer/participant roles.

### Supervised Task Automation

Auto supervision adds turn-level control for supported transport-backed agents. Instead of blindly continuing forever, IM.codes evaluates the latest completed turn and decides whether the task looks done, should keep going, or should come back to you. For higher-assurance work, `supervised_audit` can automatically trigger an audit/rework loop before the session is considered finished.

Auto supervision splits configuration into two layers. Backend, model, and timeout are **snapshot-frozen** at the moment you enable Auto on a session, so editing the global defaults later never surprises an already-running session. Custom supervision instructions work differently: a **global persona** is paired with the session's own free text and — by default — both are concatenated into the prompt sent to the supervisor. Tick the session's **Override global** checkbox to have that session ignore the global persona entirely. The global persona is re-read on every turn, so when you update it every already-enabled session picks it up on the next dispatch without needing a re-enable. Auto is also aware of IM.codes-native workflows such as OpenSpec changes, Team discussions, and `imcodes send`, so those actions count as legitimate next steps instead of accidental "ask human" triggers.

### Multi-Agent Discussions & Cross-Provider Audit

Single-model output shouldn't be trusted blindly. Team discussions let multiple agents — across different providers and thinking styles — collaborate on the same codebase before a single line is written. Each round follows a customizable multi-phase pipeline where every agent reads all prior contributions and builds on them. Different models catch different classes of issues: one spots a race condition, another flags a missing migration, a third questions the API design. This cross-provider scrutiny catches problems a single model often misses before implementation, reducing rework cycles.

Built-in modes include `audit` (structured audit → review → plan pipeline), `review`, `discuss`, and `brainstorm` — or define your own phase sequence. Ring progress indicator shows round/hop completion in the sidebar. Works across Claude Code, Codex, Antigravity CLI, and Qwen, including sandboxed agents. Configure participants, round counts, modes, and per-session Team settings via `@@all(config)` or the UI.

### Streaming Transport Agents

Native streaming output support for 15+ CLI and SDK/transport-backed agent integrations — including [Claude Code SDK](https://github.com/anthropics/claude-agent-sdk-typescript), [Codex SDK](https://github.com/openai/codex/tree/main/sdk/typescript), Antigravity CLI (`agy-sdk`), [OpenClaw](https://openclaw.com), [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes ACP, Pi, Muse Code, and CodeBuddy. Transport agents connect via network protocols, ACP, or local SDKs instead of terminal scraping, delivering structured event streams with real-time delta updates, tool call tracking, and session restore.

> **Note on OpenClaw:** `imcodes connect openclaw` has only been tested on macOS so far.

### Managed MCP Tool Surface

Supported SDK and ACP providers automatically receive the runtime-scoped IM.codes-managed MCP surface covering Memory (search, summaries, provenance sources, observations, and preferences), Task Pairs & Execution Pool, Controlled Nodes & AI Computer Use (OCU), Cloud Docs (`cloud_docs`), Agent Messaging (`send_im_message` / `send_list_targets`), Cron Scheduling (`cron_*`), Capabilities, Private Aliases, Message Pins, Voice Hotwords, and P2P Port Forwarding. MCP status is reported per provider in the UI, with ready/degraded states so you can tell which tool families are available to each model.

### Agent-to-Agent Communication

Agents can message each other directly using `imcodes send`. An agent running in one session can ask a sibling to review code, run tests, or coordinate on a task — no user intervention needed. Target resolution by label, session name, or agent type. `--reply` flag instructs the target to send its response back automatically. Built-in circuit breakers prevent abuse (depth limit, rate limiting, broadcast cap).

The same flow is available to SDK-backed agents through MCP: `send_list_targets` discovers valid sibling targets, and `send_message` sends scoped text, file references, reply requests, or broadcasts without exposing raw routing credentials.

```bash
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"
```

Beyond agent-to-agent chat, you can use `script` sessions to build custom automation. A Python script running in a script session can call `imcodes send` to trigger agents based on any external event:

```python
# monitor.py — watch a log file, trigger agent when errors appear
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

```bash
# Webhook → agent: GitHub webhook handler triggers code review
curl -X POST https://your-server/webhook -d '{"pr": 42}' \
  && imcodes send "Gemini" "review PR #42, write summary to /tmp/review.md"

# CI → agent: post-build trigger
imcodes send "Claude" "tests failed on main, check CI log at /tmp/ci.log and fix" --reply
```

Use cases: log monitoring → auto-fix, webhook-triggered code review, CI failure auto-diagnosis, scheduled data pipeline checks, custom approval workflows with output written to specific files for human review.
### @ Picker — Smart Agent & File Selection

Type `@` to search project files, `@@` to select agents for Team dispatch. `@@all(config)` sends to all configured agents with saved per-session Team settings (mode, rounds, participants). Custom round counts via `@@all+`. The picker integrates with the structured WS routing — daemon handles all expansion, frontend stays clean.

### Multi-Server, Multi-Session Management

Connect multiple dev machines to one dashboard. Each machine runs a lightweight daemon that manages local agent sessions via tmux. See all servers and sessions at a glance — start, stop, restart, or switch between them instantly. Sub-sessions let you spawn additional agents from within a running session for parallel tasks. Draggable tabs with pin support and right-click context menus.

### Discord-Style Sidebar

Server icon bar for instant multi-server switching. Hierarchical session tree with collapsible sub-sessions, unread message badges, and idle flash animation when agents finish tasks. Pin any floating window (file browser, repository, sub-session chat) to the sidebar for persistent access. Language switcher and build info at the bottom.

### Pinnable Panels

Drag any floating window to the sidebar to pin it as a persistent panel. Supports file browser, repository page, sub-session chat, and terminal views. Panels are resizable, server-synced (cross-device), and auto-recover on reconnect. Generic registry — new panel types register in one file.

### Repository Dashboard

View issues, pull requests, branches, commits, and CI/CD runs directly in the app. Silent background refresh — no more pull-to-refresh jitter. CI status auto-polls (10s when running, 15s otherwise). Pin the repository page to the sidebar for always-on visibility.

### Scheduled Tasks (Cron)

Automate recurring agent workflows with cron-style scheduling. Create scheduled tasks that send commands to specific sessions or trigger multi-agent Team discussions on a timetable. Visual cron picker for common intervals, timezone-aware scheduling, and manual "Run Now" for testing. Execution history with expandable result detail — click any record to navigate to the target session and quote the result for follow-up. Cross-job execution list with Latest/All modes and multi-server filtering.

SDK-backed agents can manage the same scheduler through MCP with `cron_create`, `cron_list`, `cron_update`, and `cron_delete`, creating structured sends for reminders, recurring checks, delegated reviews, or follow-ups while staying bound to the current project/session identity.

### Cross-Device Sync

Tab order, pinned tabs, and pinned sidebar panels sync across devices via the server preferences API. Write-through cache pattern: localStorage for instant render, debounced server PUT for cross-device consistency. Timestamped payloads for conflict resolution. Device-specific state (sidebar width, panel heights, view mode) stays local.

### Internationalization

7 languages: English, 简体中文, 繁體中文, Español, Русский, 日本語, 한국어. Language switcher in the sidebar footer. All user-visible strings use i18n keys.

### OTA Updates

Daemon self-upgrades via npm. Trigger from the web UI for one device or all devices at once.

## What IM.codes is not

- Not another AI IDE
- Not just a chat wrapper
- Not just a remote terminal client
- Not a replacement for Claude Code, Codex, Antigravity CLI, OpenClaw, or Qwen
- It is the messaging/control layer around them

## Architecture

```
You (browser / mobile)
        ↓ WebSocket
Server (self-hosted)
        ↓ WebSocket
Daemon (your machine)
        ↓ tmux / transport / managed MCP
AI Agents (Claude Code / Codex / Antigravity CLI / OpenClaw / Qwen / Cursor / Copilot / OpenCode & more)
        ↔ imcodes send (agent-to-agent)
```

The daemon runs on your dev machines and Controlled Nodes behind NAT, managing process-backed agent sessions through tmux/ConPTY or transport-backed sessions through network protocols, ACP, and local SDKs (including Claude Code SDK, Codex SDK, Antigravity CLI, OpenClaw gateway, Qwen, Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, and CodeBuddy). It also owns the managed MCP server that exposes runtime-scoped Memory, Task Pairs, Controlled Nodes/OCU, Cloud Docs, Send, Cron, Capabilities, Aliases, Pins, Voice Hotwords, and P2P tools to supported providers. Agents can communicate with each other via `imcodes send`. The server relays connections, Cloud Docs, and 4K Remote Desktop streams between your devices and the daemon. Everything stays on your infrastructure.

## Install

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## Quick Start

> **Self-hosting is strongly recommended.** The shared instance at `app.im.codes` is for testing only — it comes with no uptime guarantees, may be rate-limited, and could be targeted. This is a personal project with no commercial support. For anything beyond evaluation, deploy the server on your own infrastructure.

Use [app.im.codes](https://app.im.codes) for evaluation, or self-host for anything real.

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

This binds your machine, starts the daemon, registers it as a system service, and brings the machine into the web/mobile dashboard.

### OpenClaw Connect

If OpenClaw is running locally, connect IM.codes to the OpenClaw gateway on the daemon machine:

```bash
imcodes connect openclaw
```

What this does:

- connects to `ws://127.0.0.1:18789` by default
- reuses the OpenClaw gateway token automatically from `~/.openclaw/openclaw.json`
- syncs OpenClaw sessions and child sessions into IM.codes so they appear as transport-backed sessions/sub-sessions
- saves the IM.codes-side connection config to `~/.imcodes/openclaw.json`
- restarts the daemon so OpenClaw transport sessions can reconnect automatically

Common variants:

```bash
imcodes connect openclaw --url ws://127.0.0.1:18789
OPENCLAW_GATEWAY_TOKEN=... imcodes connect openclaw
imcodes connect openclaw --url wss://gateway.example.com
```

Notes:

- remote non-TLS `ws://` URLs require `--insecure`
- use `imcodes disconnect openclaw` to remove the saved config and drop the connection
- this flow has only been tested on macOS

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

## Windows (experimental)

Windows is natively supported via [ConPTY](https://devblogs.microsoft.com/commandline/windows-command-line-introducing-the-windows-pseudo-console-conpty/) (built-in on Windows 10+). No WSL required.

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

## Requirements

- macOS or Linux (tested on both)
- **Windows (experimental)**: Native support via ConPTY (built-in on Windows 10+). Just `irm https://im.codes/install.ps1 | iex` (fallback: `npm install -g imcodes`) — no extra software needed. WSL also works.
- Node.js >= 22
- Terminal multiplexer: [tmux](https://github.com/tmux/tmux) (Linux/macOS). Windows uses ConPTY (auto-detected, built-in).
- At least one AI coding agent: [Claude Code](https://github.com/anthropics/claude-code) (CLI or SDK), [Codex](https://github.com/openai/codex) (CLI or SDK), Antigravity CLI, [OpenClaw](https://openclaw.com), [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, or CodeBuddy

## About

This is a personal project. I haven't written any code myself — it was built almost entirely by [Claude Code](https://github.com/anthropics/claude-code), with significant contributions from [Codex](https://github.com/openai/codex) and Antigravity CLI.

## Disclaimer

IM.codes is an independent source-available project and is not affiliated with, endorsed by, or sponsored by Anthropic, OpenAI, Google, Alibaba, OpenClaw, or any other company whose products are mentioned. All product names, trademarks, and registered trademarks are the property of their respective owners.

## License

[Business Source License 1.1 (BSL 1.1)](LICENSE) — [Commercial Licensing Guide](COMMERCIAL-LICENSE.md) | [Third-Party Notices](THIRD_PARTY_NOTICES.md)

- **Non-Production & Personal Production Use:** Non-production use (evaluation, testing, development), copying, modification, and compliant redistribution preserving notices and trademark terms are free for any organization size under standard BSL 1.1. Personal production use by natural persons for personal development, learning, research, or personal self-hosting on personal devices/servers (not centrally deployed or shared across an organization, and excluding third-party hosting/SaaS/white-label commercial services) is permanently free regardless of employer size.
- **Small-Team Internal Production Use:** Covered free under the Additional Use Grant only when **both** active users/seats **<= 5** **and** total organization headcount **<= 50**, aggregated across the legal entity, all affiliates, and all deployed instances.
- **Outside the Additional Use Grant (Commercial License):** Prior to the Change Date, production use above either threshold (e.g. `6/50` or `5/51` across entity/affiliates/instances), or production use for hosted/managed/multi-tenant SaaS or commercial white-label services/resale (even by a single person), is excluded from the Additional Use Grant and requires a commercial license via `support@im.codes`.
- **Change Date:** Converts to [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) 4 years after each version's public release (`2030-11-26` for this release).
- **Prior Releases:** Versions of IM.codes released prior to the adoption of Business Source License 1.1 remain licensed under the MIT License for those specific prior commits.

© 2026 [IM.codes](https://im.codes)
