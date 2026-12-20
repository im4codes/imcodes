# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

**自托管、源码可用、零厂商绑定的 AI Force 工作台：跨厂商 Task Pairs 与执行池、内网穿透受控节点与 Computer Use、内置 4K 远程桌面、云文档 + ONLYOFFICE，以及电脑/桌面实时团队协作。**

> 别再只和一个 AI 对话，指挥一整支 AI Force。<br>
> 一座工作台，调遣所有模型与机器。<br>
> — IM.codes

IM.codes 把 AI Agent、远程电脑与团队文档统一到同一座实时工作台。**自托管、源码可用（[BSL 1.1](#许可证)）、零厂商绑定** —— 记忆、代码、文档与工具都在自己手里，任何模型与供应商随时自由切换（[Claude Code](https://github.com/anthropics/claude-code)、[Codex](https://github.com/openai/codex)、Antigravity CLI、[OpenClaw](https://openclaw.com)、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy 等）。

> **说明：** 本文件是简体中文翻译版。**英文 README（`../README.md`）是规范版本。** 若内容存在差异，以英文版为准。

## 核心支柱总览

| 核心支柱 | 解决什么问题 |
|---|---|
| **Task Pairs 与跨厂商执行池（Pair）** | 旗舰 Brain 拆解需求为依赖 Brief 与编号清单，从跨厂商执行池调度隔离的 `Executor × Auditor` 配对（原生 Split View），消除单模型盲点，跨供应商分散使用量、遇限额按执行池配置切换，通过结构化 `PASS` / `REWORK` 收敛。 |
| **受控节点与 AI Computer Use（OCU）** | 无需公网 IP、VPN 或端口映射，把内网 Linux、Windows、macOS 机器接入为 AI 可操作节点；支持有作用域的 `exec_remote`、直连/中继文件传输及 `computer_use_call` 类型化 GUI/CDP 浏览器自动化（`^^(nodeId)`）。 |
| **内置 4K 远程桌面（`AIDesk`）× `AIKVM`** | 直接内置于 IM.codes，在许可范围内免费使用。浏览器或手机随时连接 Windows、macOS、Linux 桌面（多机桌面墙最多 **16** 台），并配合 **AIKVM（~$15 AIKVMbox）** 覆盖 BIOS→OS 全链路控机。 |
| **AIKVM（约 $15 AIKVMbox IP-KVM）** | 基于约 $15 **AIKVMbox**（参考硬件：二手玩客云 + MS2109 采集卡）与 `imcodes-edge` 的 BIOS 级 AI 与人工 IP-KVM：支持 `V4L2 M2M` H.264 硬编及 MJPEG 回退、Virtual Media (MSD)、ATX GPIO、免驱 CDC-ACM `imcodes-aikvm-bridge` 及多后端兼容。独立仓：[aikvm](https://github.com/im4codes/aikvm) · [aidesk](https://github.com/im4codes/aidesk)。 |
| **云文档与协同编辑（ONLYOFFICE）** | 内置云文档 + ONLYOFFICE + DocBuilder。统一存放规范、Runbook 与 AI Skills，用 `&` 选择器直接注入对话，协同创建、转换、编辑与分享 DOCX/XLSX/PPTX/Markdown。 |
| **电脑/桌面实时协作** | 按人或分组在团队开发机、受控节点、实时会话/子会话与云文档上实时协作（`viewer` 或 `participant`），支持一键撤销；私有分组可将个人与家庭设备彻底隔离。 |
| **三屏协同与 iPhone Duo** | 桌面、平板、**iPhone Duo / 折叠屏双屏**、手机与 Apple Watch 无缝衔接，标签与面板跨端同步。 |

## 截图展示

### 桌面端

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="../landing/imcodes-sidebar.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="../landing/imcodes0.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="../landing/imcodes1.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="../landing/imcodes2.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="../landing/imcodes-nodes.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="../landing/imcodes-clouddocs.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="../landing/imcodes3.png" width="24%" /></a>
</p>

### iPad / 平板

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad2.png"><img src="../landing/imcodes-ipad2.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad3.png"><img src="../landing/imcodes-ipad3.png" width="48%" /></a>
</p>

### iPhone Duo / 折叠屏

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo1.png"><img src="../landing/imcodes-duo1.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo2.png"><img src="../landing/imcodes-duo2.png" width="48%" /></a>
</p>

### 手机端

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m0.png"><img src="../landing/imcodes-m0.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m1.png"><img src="../landing/imcodes-m1.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m2.png"><img src="../landing/imcodes-m2.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m3.png"><img src="../landing/imcodes-m3.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m4.png"><img src="../landing/imcodes-m4.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m5.png"><img src="../landing/imcodes-m5.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m6.png"><img src="../landing/imcodes-m6.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m7.png"><img src="../landing/imcodes-m7.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m8.png"><img src="../landing/imcodes-m8.png" width="18%" /></a>
</p>

### Apple Watch

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch1.png"><img src="../landing/imcodes-watch1.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch0.png"><img src="../landing/imcodes-watch0.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch2.png"><img src="../landing/imcodes-watch2.png" width="31%" /></a>
</p>

手表支持会话快速查看、未读计数、推送通知，以及直接在手腕上快速回复。

## Task Pairs 与跨厂商执行池

不再把希望寄托在单一对话窗口的单模型输出，而是像工程团队一样调度一整支 AI Force。

- **Brain 拆解与依赖管理。** 旗舰 Brain 将需求拆解为带依赖关系的 Brief 与编号 `[ ][ ]` 清单（`pair_create`、`pair_task_update`），在隔离的 git worktree 或任务目录中并发推进。
- **跨厂商执行池。** 在 Claude Code、Codex、Antigravity CLI、Qwen 等之间混编旗舰与次主力模型，交叉补齐单模型盲点，并跨供应商分散使用量、遇限额按执行池配置切换。
- **原生 Split View（Executor × Auditor）。** 左侧实现、右侧审计实时同屏可见，配合实时清单勾选与结构化 `PASS` / `REWORK` 收敛（`pair_verdict`）。
- **Global Task Mode 与零绑定。** 跨服务器编排多阶段任务流水线，随时自由切换模型与供应商。

## 受控节点与内置 4K 远程桌面（`AIDesk` × `AIKVM`）

把内网 Linux、Windows 和 macOS 电脑变成 AI 可直接操作、人类随时可接管的节点——无需公网 IP、VPN 或端口映射。**AIDesk**（OS 层 4K 远桌）与紧随其后的 **AIKVM**（BIOS 层 `~$15 AIKVMbox`）配合，覆盖从 BIOS 救砖到桌面自动化的全链路控机。

- **一支 AI Force，掌控多台机器。** 输入 `^`（或 `^^(nodeId)`）即可在对话中指定目标机器，执行有作用域的 `exec_remote` 命令、直连/中继传输文件，并通过 `computer_use_call` 与 [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use)（Leo, MIT）操作桌面软件或 CDP 浏览器。
- **内置 4K 远程桌面。** 从浏览器或手机直接打开 Windows、macOS、Linux 远程桌面，支持触控手势、虚拟鼠标与画质切换。
- **多主机桌面墙（最多 16 台）。** 同屏并发监看与切换多达 16 台主机画面（截图演示 4 机分屏），关键时刻人类始终握有最高控制权。
- **权限隔离，随时撤销。** 每台节点使用独立凭证，不混入普通会话列表，权限可一键关闭或撤销。

## AIKVM — BIOS 级 IP-KVM（约 $15 AIKVMbox）

将约 $15（¥100 以内）的 **AIKVMbox**（参考硬件：二手 Amlogic S805 + MS2109 HDMI 采集卡）变为由 `imcodes-edge` 管理的 BIOS 级 AI 与人工 IP-KVM 节点（**Powered by IM.codes**）。独立展示仓库：[im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk)。

- **WebRTC P2P/TURN 与最高 60Hz 采集：** 宣告 `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1`，零 HTTP/WS 视频或键鼠中转，100% 复用标准画质选单、帧率偏好与 `relayBitrateCapBps` 中转带宽控流（附 MJPEG 自动回退与退避恢复）。采集卡原生支持最高 **60Hz**（`1080p`/`720p`）：直连不设人为帧率上限，中转按带宽控流。
- **USB OTG HID、虚拟介质 (MSD) 与 ATX：** 支持 USB OTG HID / CH9329 键鼠、镜像上传或远端 URL 拉取挂载，原生 `/dev/gpiochipN` ATX 电源控制并自动兼容读取既有 One-KVM SQLite 配置，支持 **7 级硬件序列号自动命名绑定**以区分多台 `AIKVMbox`。
- **免驱 AI 串口桥与跨系统键位：** `crates/imcodes-aikvm-bridge/` 通过 Windows CDC-ACM 串口提供 UI 树采集与绕过中文输入法的 `OP_TYPE_TEXT`（无桥接自动回退 USB HID），并支持被控机系统自动探测 / 手动按机记住及 `macOS ↔ Windows/macOS/Linux` 键位映射对齐。
- **运维与控制台体验：** 终端跳过首次设密向导直接进入 root Shell（只读识别 Armbian 钩子），固定单行状态栏不挤占画面高度；兼容 One-KVM v2、PiKVM（`kvmd`）、NanoKVM 与 JetKVM 适配器，附 `scripts/aikvm-lan-provision.mjs`。

### 实测管线基准（真实 `AIKVMbox` 硬件）

静态 musl ARMv7 单文件（**7.5 MB**，零系统 `.so` 依赖；未引入 `libyuv`），`1920×1080` MJPG 4:2:2 → `/dev/video0` Meson V4L2 M2M 硬编 H.264：

| 指标 | 实测结果 |
|---|---:|
| `decode_ms`（1080p 单核） | **49.0–67.4 ms**（4 核约 12–17 ms/帧，`libjpeg-turbo` NEON） |
| `pack_ms`（YUV→NV12） | **16.3–23.8 ms** |
| `hw_ms`（Meson V4L2 M2M 硬编） | **19.0–21.4 ms** |
| 降帧 / CPU / 内存 | **0 降帧** · 约 15.5% CPU（61.9%/400%）· 活跃 **39.8 MB**（待机 **7.5 MB**） |

*说明：采集卡原生支持最高 **60Hz**（`1080p`/`720p`）；直连不设人为帧率上限，TURN 中转按带宽控流（`relayBitrateCapBps`）。*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="AIKVMbox 1920x1080 H.264 V4L2 M2M 控制画面" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="Virtual Media MSD 镜像挂载界面" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="AIKVM 拓扑图" /></a>
</p>

### 参考硬件清单（约 $15 / ¥100 以内，二手参考价）

| 组件 | 规格 / 作用 | 参考价 |
|---|---|---|
| 玩客云（OneCloud） | Amlogic S805 · 1GB 内存 · 8GB eMMC · 千兆网口 | 约 $4–8（¥20–50） |
| MS2109 HDMI→USB | 1080p HDMI 视频采集棒 | 约 $5–6（¥30–40） |
| 线材与 ATX（可选） | USB 双公线 OTG、HDMI 线、网线、可选 GPIO ATX 电源线 | 约 $3–5 |

### 开源 KVM 引用与许可证声明

| 项目 | Stars | 许可证 | 说明 |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | 玩客云改造 IP-KVM 标杆（`docs.one-kvm.cn`） |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | 树莓派 IP-KVM 生态（`kvmd`, `pikvm.org`） |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | 低价 RISC-V SG2002 IP-KVM（`wiki.sipeed.com/nanokvm`） |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | Go + WebRTC H.264 现代 IP-KVM（`jetkvm.com`） |

> **许可证合规声明：** IM.codes 采用 **BSL 1.1** 许可证。上述开源项目仅用于生态致谢、方案对比与协议兼容对接，**IM.codes 未拷贝任何 GPL/AGPL 源码**。

## 云文档与协同编辑

用内置云文档（ONLYOFFICE + DocBuilder）把项目规范、Runbook、架构说明和 AI Skills 与代码管理在一起。

- **`&` 选择器一键注入对话。** 在输入框输入 `&` 即可选择并注入任何云文档，SDK Agent 也能通过托管 `cloud_docs` MCP 工具列表、读取、编辑、转换与分享文档。
- **ONLYOFFICE + DocBuilder。** 在线协同编辑 DOCX、XLSX、PPTX 与 Markdown，支持格式转换与团队权限共享。

## 电脑、服务器与桌面实时团队协作

按人或分组在团队开发电脑、受控节点、实时会话、子会话与云文档上开展实时协作——如同在同一个项目上使用远程桌面和结对编程——同时守住基础设施控制权。

- **分级角色。** `viewer` 适合只读旁观与审阅；`participant` 可在授权团队开发机上实时结对协作、向覆盖会话发送 prompt 或操作节点，协作消息自动标注真人 actor。
- **一键撤销与私有分组。** 随时降级或撤销协作权限，并通过私有分组将个人与家庭电脑与团队协作工作空间彻底隔离。

## 下载

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS、iPadOS 与 Apple Watch：** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424)（支持手腕查看会话列表、未读计数与快捷回复）
- **网页版：** [app.im.codes](https://app.im.codes)
- **Android 最新版（R2 CDN）：** [APK（Google Play）](https://im.codes/api/downloads/latest/android-with-fcm) · [APK（无谷歌独立版）](https://im.codes/api/downloads/latest/android-without-fcm)
- **桌面端安装包最新版（R2 CDN）：** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **历史版本：** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## 为什么做这个

当你离开电脑时，大多数 coding-agent 工作流都会断掉。agent 仍然在终端里运行，但继续工作通常意味着 SSH、tmux attach、远程桌面，或者只能等你回到电脑前。

这只是问题的一半。复杂 coding-agent 工作还需要更稳的判断：单个模型容易陷入定式、漏掉问题，复杂任务上的输出也可能不稳定。切换 provider 可以带来新视角，但如果没有共享上下文，也容易丢掉前文和项目记忆。

[IM.codes](https://im.codes) 同时解决这两类问题。它让这些会话在手机或网页上始终可达：打开终端、检查文件和 Git 变更、在其他设备上预览 localhost、在任务完成时收到通知、邀请另一个人进入同一会话或服务器，并继续调度多个 agent。它也把下文的「共享代理上下文与记忆」和「跨模型审计与团队讨论」连在一起：可持久召回的是已完成工作的摘要记忆，团队讨论则是在代码落地前进行的结构化跨模型审阅。它不能让输出完美，但能减少单模型盲点，让复杂工作在更多审阅下更容易收敛。

它不是另一个 AI IDE，也不是普通的远程终端。它是围绕终端型 coding agent 的消息、记忆与审阅层。

## OpenSpec 自动交付

对于基于 OpenSpec 的变更，Auto Deliver 会把一个 change 目录变成端到端的受监督交付运行：提案/规格审计、实现、验证、团队审计、自动模块打分、返工门控和可见的最终交接。

- **一键启动变更流水线。** 从 transport 型 coding session 上启动，IM.codes 会解析所属主会话、锁定 Team 通道防止冲突运行、读取 `tasks.md`，并在 UI 中保持实时运行状态。
- **实现前先做规格审计。** 可选的提案/规格 audit-repair 使用常规 Team 流程（默认 `audit>review>plan`），并读取权威 JSON，而不是盲信聊天摘要。
- **按任务驱动实现循环。** daemon 会把聚焦的实现 prompt 发回同一 session，只处理该 OpenSpec 变更，跟踪 checked/unchecked 任务，并展示从项目 manifest 中发现的安全验证命令候选。
- **自动模块打分。** 每轮审计都会对 `spec`、`tasks`、`implementation`、`tests`、`risk` 给出结构化评分，证据和摘要显示在运行详情里，而不是埋在聊天文本中。
- **实现审计与返工门控。** 最终带评分的 `PASS`、`REWORK` 或 `BLOCKED` 判定会决定运行是通过、在限制内继续修复，还是需要人工决策。
- **失败即回退，用户保留最终控制权。** 审计输出无效、时间/次数耗尽、人工干预、Team 状态不兼容或任务不可读时，Auto Deliver 会要求人工输入。它不会 stage、commit 或 push 代码。

## 协作编程

邀请协作者加入当前标签页、子会话或团队开发服务器开展实时协作。`viewer` 适合只读 review；`participant` 可以在覆盖范围内的会话中实时结对协作并发送 prompt。协作消息会标注真人 actor，权限可在 UI 中降级或撤销。

## 共享代理上下文与记忆

IM.codes 会持续把已完成的代理工作沉淀成可复用记忆，并在后续会话中自动回灌这些上下文。

- **保存的是问题 → 解决方案，不是日志噪音。** 只有最终 `assistant.text` 会进入记忆；流式 delta、tool call、tool result 和中间噪音都会被排除。
- **个人记忆支持可选云同步。** 原始和处理后的记忆始终保留在本地；处理后的摘要可以按需同步到用户级云端池，在多台设备之间共享。
- **企业共享上下文可查询、可检查。** 团队可以把经验发布到 workspace/project 作用域，在 UI 里查询、查看统计，而不是把上下文藏在不可见的 prompt 里。这部分仍在持续开发中，还没有经过完整的生产级测试。
- **多语言召回。** 本地语义搜索和基于 pgvector 的服务端召回使用多语言 embedding，可以跨中英日韩西俄等语言找到相关修复经验。
- **按消息和按会话启动自动注入。** 相关历史会在发送消息前和 session 启动时自动注入，并通过 timeline 卡片显示召回内容、原因、相关性分数、召回次数和最后使用时间。
- **用户可见、可控。** Shared Context UI 分离 raw events、processed summaries、cloud memory 和 enterprise memory，并提供查询、预览、archive/restore 与处理配置控制。

## 托管 MCP 工具

IM.codes 会向支持的 SDK 型 provider 暴露由 daemon 管理的 stdio MCP server。Agent 可以使用同一个运行时作用域内的工具面完成记忆、Task Pairs 与执行池编排、受控节点与 Computer Use（OCU）、云文档、agent 间消息、定时调度、Capabilities 管理、私有别名、消息置顶、语音热词及 P2P 端口转发，而不需要接触原始认证 token 或临时 shell 命令。

- **记忆召回、来源与写入。** `search_memory` 与 `list_memory_summaries` 在绑定命名空间中检索过往工作与紧凑摘要，`get_memory_sources` 将命中展开成来源片段；`save_observation` 与 `save_preference` 保存事实、决策与用户偏好。
- **Task Pairs 与执行池。** `pair_create`、`pair_dispatch`、`pair_verdict`、`pair_close`、`pair_task_update` 以及 `execution_pool_get` / `execution_pool_set` 跨供应商协同独立的 Executor × Auditor 配对流程。
- **受控节点与 AI Computer Use。** `list_machines`、`exec_remote`、`send_file_to_machine`、`fetch_file_from_machine`、`computer_use_docs` 和 `computer_use_call` 安全操作内网机器与桌面/浏览器自动化。
- **云文档与协同工具。** `cloud_docs` 支持列表、读取、创建、转换、编辑与分享 ONLYOFFICE / DocBuilder 文档，并配套私有别名（`resolve_alias`、`save_alias`）、Capability 管理（`capability_*`）、消息置顶、语音热词与 P2P 端口转发（`p2p_*`、`port_forward_*`）。
- **Agent 消息与 Cron 调度。** `send_list_targets` 与 `send_im_message`（`send_message`）通过受保护的 `imcodes send` 管线协同兄弟会话；`cron_create`、`cron_list`、`cron_update`、`cron_delete`（及 `cron_*_self`）管理带目标、过期时间与时区的结构化定时任务。
- **运行时身份与运维可见性。** 工具调用在运行时绑定到当前 session、project、user 和 server，无法伪造路由或命名空间字段；Shared Context UI 按托管 provider 展示就绪状态、工具族门控、降级原因与脱敏调用记录。

## 受监督执行与 Auto Audit

IM.codes 可用你自己的 supervisor 提示词对支持的 agent session 做逐轮驱动 —— 每一轮 idle 边界上结构化判定是 auto-continue、交还给你，还是触发一次 audit 闭环，而不是让你每轮手动打 "continue"。

- **按 session 配置 Auto 模式。** 可以为每个 session 单独设置 `off`、`supervised` 或 `supervised_audit`，而不是对所有会话强行使用同一套策略。
- **在 idle 边界做完成判定。** 当一轮完成后，IM.codes 会把结果判成 `complete`、`continue` 或 `ask_human`，并把后续 continue prompt 直接发回同一 session。
- **失败即回退的自动化。** Auto supervision 会保持在 timeline/footer 中可见，使用结构化判定，并在超时、输出无效或配置错误时把控制权还给你，而不是默默猜测。
- **可选的 audit → rework 闭环。** 在 `supervised_audit` 中，已完成的回合可自动进入审计流程，并在交还控制权前把返工 brief 发回同一 session。
- **全局默认值 + 单 session 覆盖。** 你可以先设置默认的 supervisor backend/model/timeout，再按需在某个 session 上覆盖 backend/model/timeout、审计模式和自定义提示词。
- **理解 IM.codes 原生工作流。** Auto supervision 会把 OpenSpec 工作流、团队讨论/评审流程，以及 `imcodes send` 式的 agent 协作视为正常下一步，而不是立即停下来要求人工介入。

## 功能

### 私有别名

保存归当前用户所有的可复用文本片段，在输入框键入 `;` 搜索，或直接插入 `;;(name)` 标记。消息里会保留可见标记，IM.codes 在带外解析并把真实值交给 agent。Agent 也可通过托管 MCP 工具创建、搜索、编辑和解析别名；批量列表只暴露元数据，避免一次调用把所有别名值送进模型上下文。

### 被控节点（Controlled Nodes）

注册一台或多台电脑，输入 `^` 选择目标（或直接插入 `^^(name)`），获授权的 agent 就能在选中的机器上执行任务。它可以运行有作用域的命令、传输单个文件，并调用类型化 Computer Use 工具，适合在同一段对话里操作和协调一组电脑。执行能力由所有者启用并可随时撤销，每台节点使用独立凭证，也不会混入普通 server/session 列表。下载链接会过期，但已经下载的安装包可以保留，并重复用于注册多台机器。

### 内置 4K 远程桌面

受支持的 **Windows、macOS 和 Linux** 被控节点与服务器可直接向获授权的所有者与参与者提供浏览器及移动端实时 4K 远程桌面——还支持多主机桌面墙，最多同时监看并切换 16 台主机（截图演示 4 机分屏）。支持控制/观看模式、显示器与分辨率/清晰度切换，也允许多名获授权用户协同查看或操作；移动端提供触控导航与虚拟鼠标，方便从手机或平板完整控制桌面。

远程桌面会自动选择最优连接并在直连不可用时自动回退。权限可随时撤消，关键时刻人类始终拥有最终控制权。

### Computer Use 与浏览器自动化

受支持的 SDK agent 可以通过类型化 Computer Use 工具控制桌面应用。跨平台桌面应用控制集成了 Leo（[iFurySt](https://github.com/iFurySt)）开发、采用 [MIT 许可证](https://github.com/iFurySt/open-codex-computer-use/blob/main/LICENSE)的 [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use)；这里明确感谢该项目提供的这项集成能力。

浏览器自动化则是 IM.codes 独立实现的功能，直接使用 Chrome DevTools Protocol（CDP）：agent 可打开、检查、导航、点击、填写和执行页面脚本，默认返回结构化文本，仅在请求时附带截图。托管浏览器还会暴露仅限本机回环访问的 CDP 端点，方便本机 Python 或 Node 脚本复用同一个浏览器实例完成复杂任务，而无需再启动一个浏览器。

### 远程终端

可以从任意浏览器完整访问 agent 会话终端——无需 SSH、VPN 或端口转发。支持原始终端模式（原生 CLI 体验）与结构化聊天视图（解析工具调用、thinking block 和流式输出）之间切换。实时 PTY 流以 12fps 更新，没有消息条数限制。

### 文件浏览与 Git 变更

用树形结构浏览项目文件。可以从任意设备上传文件、图片和照片，也可以直接从服务器下载文件。Changes 标签页显示 git status，并给出每个文件彩色的 `+新增` / `-删除` 行数。点击文件可打开悬浮预览窗口，支持语法高亮、diff 视图、HTML 快速渲染预览和每 5 秒自动刷新。聊天里解析到的本地文件链接也有快捷操作：HTML 文件可打开安全渲染预览，本地图片路径会直接原地显示缩略图，点击后悬浮放大。文件浏览器还可以固定到侧边栏，并自动跟随当前活动标签的项目目录。

### 本地 Web 预览

可以在手机、平板或远端浏览器上预览你本机的开发服务器，而无需部署。daemon 会通过安全的 WebSocket 隧道把 `localhost` 流量代理到服务器。HTML 重写和运行时补丁会处理 URL 映射，使链接、fetch 和 WebSocket 都能正常工作。支持通过 WebSocket 隧道实现 HMR / 热更新。不需要公开 URL，也不依赖第三方隧道——流量只在你自己的 IM.codes 服务器中转。

### 移动端、手表与通知

完整支持移动端，包含生物识别认证和推送通知。Shell 会话在手机上也支持交互式键盘输入（类似 SSH）。子会话预览卡始终显示最新消息。Toast 通知可直接跳转到对应会话。Apple Watch 支持会话快速查看、未读计数和快速回复。

### OpenSpec 自动交付

用结构化流水线交付一个规格驱动变更：提案/规格审计、实现 prompt、manifest 感知的验证建议、团队审计/返工、对 spec/tasks/implementation/tests/risk 的自动模块打分，以及失败即回退的最终交接。运行条会显示阶段进度、任务数、审计轮次、证据和终止原因，避免自动化变成不可见的后台代理。

### 协作编程

在实时 session 中与队友一起进行 pair programming 实时协作，或邀请多人进入有作用域的开发机/server 工作区，并用 viewer/participant 区分权限。

### 跨模型审计与团队讨论

单模型输出不应被盲目信任。团队讨论让多个 agent——跨不同 provider 和思维风格——在写代码之前就对同一代码库进行协作分析。每轮遵循可自定义的多阶段流程，每个 agent 读取所有前序贡献并在此基础上输出。不同模型捕获不同类别的问题：一个发现竞态条件，另一个指出遗漏的 migration，第三个质疑 API 设计。这种跨 provider 交叉审查能在实现前发现单个模型常漏掉的问题，减少返工。

内置模式包括 `audit`（结构化 audit → review → plan 流水线）、`review`、`discuss` 和 `brainstorm`，也可以自定义阶段序列。侧边栏中的环形进度条会显示 round / hop 完成情况。支持 Claude Code、Codex、Antigravity CLI 和 Qwen，也兼容带 sandbox 的 agent。通过 `@@all(config)` 或 UI 配置参与者、轮次、模式和团队设置。

### 流式 Transport Agents

为 15+ 种 CLI 与 SDK/transport 型 agent 提供原生流式输出支持——涵盖 [Claude Code SDK](https://github.com/anthropics/claude-agent-sdk-typescript)、[Codex SDK](https://github.com/openai/codex/tree/main/sdk/typescript)、Antigravity CLI（`agy-sdk`）、[OpenClaw](https://openclaw.com)、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes ACP、Pi、Muse Code 与 CodeBuddy。Transport 型 agent 通过网络协议、ACP 或本地 SDK 连接，而不是依赖终端抓取，从而提供结构化事件流、实时 delta 更新、工具调用跟踪与会话恢复。

> **OpenClaw 说明：** `imcodes connect openclaw` 目前只在 macOS 上验证过。

### 托管 MCP 工具面

支持的 SDK 与 ACP provider 会自动获得运行时作用域的 IM.codes 托管 MCP 工具面，涵盖记忆（搜索、摘要、来源展开、观察与偏好写入）、Task Pairs 与执行池、受控节点与 AI Computer Use（OCU）、云文档（`cloud_docs`）、Agent 消息（`send_im_message` / `send_list_targets`）、Cron 调度（`cron_*`）、Capabilities、私有别名、消息置顶、语音热词及 P2P 端口转发。UI 会按 provider 上报 ready/degraded 状态，让你清楚每个模型实际可用的工具族。

### Agent 到 Agent 通信

agent 可以通过 `imcodes send` 直接互相发送消息。一个会话中的 agent 可以请求另一个兄弟会话去 review 代码、跑测试或协同处理任务——无需用户手动中转。支持按 label、session 名或 agent 类型解析目标。`--reply` 参数会要求对方自动把结果发回。内置了防滥用的保护：深度限制、速率限制和广播上限。

同一条通路也通过 MCP 暴露给 SDK 型 agent：`send_list_targets` 发现有效兄弟目标，`send_message` 发送有作用域的文本、文件引用、回复请求或广播，同时不会暴露原始路由凭证。

```bash
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"
```

除了 agent-to-agent 聊天，你还可以使用 `script` 会话构建自定义自动化。一个运行在 script 会话中的 Python 脚本可以调用 `imcodes send`，根据任意外部事件触发 agent：

```python
# monitor.py — watch a log file, trigger agent when errors appear
import subprocess, time

while True:
    with open("/var/log/app.log") as f:
        for line in f:
            if "ERROR" in line:
                subprocess.run([
                    "imcodes", "send", "Claude",
                    f"Fix this error and write the patch to /tmp/fix.patch:
{line}"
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

适用场景包括：日志监控自动修复、Webhook 触发代码评审、CI 失败自动诊断、定时数据管道检查，以及需要把结果写入指定文件供人工审批的自定义工作流。

### @ 选择器——智能 Agent 与文件选择

输入 `@` 搜索项目文件，输入 `@@` 选择 agent 用于团队分发。`@@all(config)` 会按照当前会话保存的 团队设置（模式、轮数、参与者）发送给所有已配置 agent。通过 `@@all+` 可以自定义轮数。前端只负责选择，具体展开由 daemon 通过结构化 WS 路由完成。

### 多服务器、多会话管理

你可以把多台开发机接到同一个面板里。每台机器运行一个轻量 daemon，通过 tmux 管理本地 agent 会话。你可以在一个界面里查看所有 server 和 session，并即时启动、停止、重启或切换。Sub-session 允许你在运行中的主会话内部再启动更多 agent 来并行处理任务。支持可拖拽标签、固定和右键菜单。

### Discord 风格侧边栏

支持 server 图标栏快速切换服务器。层级式会话树支持折叠 sub-session、未读消息徽标，以及 agent 完成任务时的 idle 闪烁动画。任意悬浮窗口（文件浏览器、仓库页、子会话聊天）都可以固定到侧边栏。语言切换器和构建信息在底部。

### 可固定面板

任何悬浮窗口都可以拖到侧边栏并固定为常驻面板。支持文件浏览器、仓库页面、子会话聊天和终端视图。面板可调整大小、通过服务器同步到多设备，并在重连后自动恢复。底层是通用注册机制，新面板类型只需在一个文件里注册。

### 仓库看板

可以直接在应用里查看 issue、pull request、branch、commit 和 CI/CD 运行状态。后台静默刷新，不会出现下拉刷新抖动。CI 状态自动轮询（运行中每 10 秒，否则每 15 秒）。仓库页面也可以固定到侧边栏，常驻显示。

### 定时任务（Cron）

支持以 cron 风格自动化重复性的 agent 工作流。你可以创建定时任务，按时间表向某个 session 发送命令，或触发多 agent 的团队讨论。提供常见周期的可视化 cron 选择器、时区感知调度，以及用于调试的“立即运行”。执行历史支持展开查看详情，点击任何记录都可以跳转到目标会话并引用结果继续跟进。还支持跨任务执行列表的 Latest / All 模式和多服务器筛选。

SDK 型 agent 也可以通过 MCP 使用同一个调度器：`cron_create`、`cron_list`、`cron_update` 和 `cron_delete` 可创建提醒、周期检查、委托 review 或后续 follow-up 的结构化发送任务，并保持绑定在当前项目/session 身份内。

### 跨设备同步

标签顺序、固定标签和固定侧边栏面板会通过服务器偏好 API 在多设备之间同步。采用写穿缓存模式：本地 localStorage 用于即时渲染，服务器端使用防抖 PUT 以保证跨设备一致性。通过带时间戳的 payload 解决冲突。设备特有状态（侧边栏宽度、面板高度、视图模式）仍然保留在本地。

### 国际化

支持 7 种语言：English、简体中文、繁體中文、Español、Русский、日本語、한국어。侧边栏底部有语言切换器。所有用户可见字符串都通过 i18n key 管理。

### OTA 更新

daemon 可以通过 npm 自升级。也可以从 Web UI 为单台设备或全部设备触发升级。

## IM.codes 不是什么

- 不是另一个 AI IDE
- 不是聊天壳子
- 不只是远程终端客户端
- 不是 Claude Code、Codex、Antigravity CLI、OpenClaw 或 Qwen 的替代品
- 它是围绕这些工具的消息与控制层

## 架构

```
You (browser / mobile)
        ↓ WebSocket
Server (self-hosted)
        ↓ WebSocket
Daemon (your machine)
        ↓ tmux / transport / managed MCP
AI Agents (Claude Code / Codex / Antigravity CLI / OpenClaw / Qwen / Cursor / Copilot / OpenCode 等)
        ↔ imcodes send (agent-to-agent)
```

Daemon 运行在你的开发机与内网受控节点上，通过 tmux/ConPTY 管理进程型 agent，并通过网络协议、ACP 或本地 SDK 管理 transport 型 agent（包含 Claude Code SDK、Codex SDK、Antigravity CLI、OpenClaw gateway、Qwen、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code 与 CodeBuddy）。它也负责托管 MCP server，向支持的 provider 暴露运行时作用域内的记忆、Task Pairs、受控节点/OCU、云文档、Send、Cron、Capabilities、别名、置顶、语音热词及 P2P 工具。Agent 之间可以用 `imcodes send` 互相通信。自托管 Server 负责在多端设备与 daemon 之间中转连接、云文档和 4K 远程桌面流。所有数据都留在你自己的基础设施里。

## 安装

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## 快速开始

> **强烈建议自托管。** 共享实例 `app.im.codes` 只用于测试，没有可用性保证，可能会被限流，也可能成为攻击目标。这是个人项目，没有商业支持。除了评估之外，建议部署到你自己的基础设施。

你可以用 [app.im.codes](https://app.im.codes) 做体验，或者在正式使用时自行部署。

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

这条命令会把你的机器绑定到 IM.codes，启动 daemon，把它注册成系统服务，并让这台机器出现在网页和移动端面板里。

### OpenClaw 连接

如果本机正在运行 OpenClaw，可以在 daemon 所在机器上把 IM.codes 连接到 OpenClaw gateway：

```bash
imcodes connect openclaw
```

这条命令会做以下事情：

- 默认连接到 `ws://127.0.0.1:18789`
- 自动复用 `~/.openclaw/openclaw.json` 中的 OpenClaw gateway token
- 把 OpenClaw 的主会话和子会话同步到 IM.codes，显示为 transport-backed session / sub-session
- 把 IM.codes 侧的连接配置保存到 `~/.imcodes/openclaw.json`
- 重启 daemon，使 OpenClaw transport 会话能自动重连

常见变体：

```bash
imcodes connect openclaw --url ws://127.0.0.1:18789
OPENCLAW_GATEWAY_TOKEN=... imcodes connect openclaw
imcodes connect openclaw --url wss://gateway.example.com
```

注意：

- 远程的非 TLS `ws://` 地址需要加 `--insecure`
- 可以通过 `imcodes disconnect openclaw` 删除保存的配置并断开连接
- 这条流程目前只在 macOS 上测试过

## 自托管

### 一键部署

在同一台机器上部署 server + daemon。需要 Docker，以及一个 DNS 已指向服务器的域名。

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

这条命令会自动生成全部配置，启动 PostgreSQL + server + Caddy（自动 HTTPS），创建管理员账户，并绑定本机 daemon。最后会打印出凭据。

如果要连接更多机器：

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
imcodes bind https://imc.example.com/bind/<api-key>
```

### 手动部署

如果你希望手动配置：

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # generates .env with random secrets, prints admin password
docker compose up -d
```

生成的 `docker-compose.yml` 已经默认使用 `pgvector/pgvector:pg18` 作为 PostgreSQL 镜像。

然后访问 `https://your-domain`，使用 `admin` 和打印出来的密码登录。之后使用 `imcodes bind` 绑定你的开发机。

## Windows（实验性）

Windows 通过 [ConPTY](https://devblogs.microsoft.com/commandline/windows-command-line-introducing-the-windows-pseudo-console-conpty/) 原生支持（Windows 10+ 内置），不需要 WSL。

### 安装与绑定（Windows）

```powershell
irm https://im.codes/install.ps1 | iex
# fallback: npm install -g imcodes
imcodes bind https://app.im.codes/bind/<api-key>
```

### 升级（Windows）

```cmd
imcodes upgrade
```

你也可以从网页面板远程触发升级（会向 daemon 发送 upgrade 命令）。

### 故障排查（Windows）

如果 daemon 在自动升级后停止运行，可以重建启动链：

```cmd
imcodes repair-watchdog
```

这条命令会使用当前的 Node.js 和 imcodes 路径重写 watchdog 脚本和计划任务。适用于 Node.js 版本切换（nvm、fnm）之后，或者 daemon 升级后无法重启的情况。

如果升级后 `imcodes` 提示 “not recognized as internal or external command”，通常是 npm 全局目录没有加入 PATH。可以这样修复：

```cmd
npm prefix -g
```

复制输出路径并把它加入 PATH：

```cmd
setx PATH "<npm-prefix-path>;%PATH%"
```

然后打开一个**新的**终端窗口。

检查 daemon watchdog 日志：

```
%USERPROFILE%\.imcodes\watchdog.log
```

## 运行要求

- macOS 或 Linux（都已验证）
- **Windows（实验性）**：通过 ConPTY 原生支持（Windows 10+ 内置）。运行 `irm https://im.codes/install.ps1 | iex`（兜底 `npm install -g imcodes`）即可，不需要额外软件。WSL 也可用。
- Node.js >= 22
- 终端复用器：[tmux](https://github.com/tmux/tmux)（Linux/macOS）。Windows 使用 ConPTY（自动检测，系统内置）。
- 至少安装一个 AI coding agent：[Claude Code](https://github.com/anthropics/claude-code)（CLI 或 SDK）、[Codex](https://github.com/openai/codex)（CLI 或 SDK）、Antigravity CLI、[OpenClaw](https://openclaw.com)、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code 或 CodeBuddy

## 关于

这是一个个人项目。我自己几乎没写代码——它基本由 [Claude Code](https://github.com/anthropics/claude-code) 构建完成，[Codex](https://github.com/openai/codex) 和 Antigravity CLI 也提供了大量贡献。

## 免责声明

IM.codes 是一个独立源码可用（source-available）项目，与 Anthropic、OpenAI、Google、阿里巴巴、OpenClaw 以及本文提到的其他公司不存在附属、背书或赞助关系。所有产品名、商标和注册商标均归其各自所有者所有。

## 许可证

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [商业授权说明](../COMMERCIAL-LICENSE.md) | [第三方组件声明](../THIRD_PARTY_NOTICES.md)

- **非生产使用与个人生产使用：** 在保留版权/协议声明及遵守商标限制的前提下，非生产环境评估/测试、复制、修改与合规再分发对任意规模组织均免费；自然人在个人设备/服务器上用于个人开发、学习、研究或个人自托管的个人使用永久免费（非组织集中部署或跨团队共享，且不用于第三方托管/SaaS/白标商业服务），不受雇主规模限制。
- **小型团队内部生产使用：** 仅当按法律实体、所有关联公司/子公司及所有部署实例**合并计算**同时满足活跃用户/席位 **<= 5 人**且组织总人数 **<= 50 人**时，内部生产使用才属于附加使用授权的免费范围。
- **超出附加授权范围（需商业授权）：** 在开源转换日前，合计超过任一阈值（如 `6/50` 或 `5/51`）的内部生产使用，或向第三方提供托管服务、多租户 SaaS、白标转售的生产使用（即使只有 1 人），均**不属于**附加生产使用授权范围，请联系 `support@im.codes` 获取商业授权。
- **开源转换：** 每个版本公开发布满 4 年后自动转为 [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)（本版本转换日期为 `2030-11-26`）。

© 2026 [IM.codes](https://im.codes)
