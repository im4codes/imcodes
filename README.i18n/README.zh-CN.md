# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

📖 **[完整在线使用手册 →](https://im.codes/guide/zh-CN.html)**

**管理多项目、多任务、多设备、多AI，就应该像喝水一样简单！**

> 别再只跟一个 AI 聊天了。指挥一支 AI 军团。<br>
> 一个工作台，所有模型与机器尽在掌握。<br>
> — IM.codes

IM.codes 是一座**自托管、源码公开、个人使用完全免费**的 **AI Agent IM** 工作台，专为同时推进 5–10 个并行项目、管理多台机器打造——并且 **100% 自举研发**（由 IM.codes 自己构建、测试并持续交付）。**编程只是其中一个工作流：** 服务器运维、Office 云文档（`DOCX`/`XLSX`/`PPTX`）、定时任务以及 **`Remote Computer Use（RCU 远程 AI 控机）`** 全部跑在同一个闭环里。**中立自部署、零厂商锁定：** 记忆、规范、文档与工具全部留在你自己手里——任意 AI 厂商一键切换就像**换加油站一样容易**，封号或换更强模型零损失接续。手头任意一台闲置小电脑或廉价云主机都能做成 **24×7 AI 机器人**——只要在地球上有网，给其他设备装上**受控节点**即可通过 **Remote Computer Use (RCU)** 随时远程控制。通过**原生 SDK 与 ACP 协议直连**，开箱即用支持 18+ 主流 AI 引擎自由混用与切换（[Claude Code](https://github.com/anthropics/claude-code)、[Codex](https://github.com/openai/codex)、Antigravity CLI、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy 等）。

> **说明：** 本文件是简体中文翻译版。**英文 README（`../README.md`）是规范版本。** 若内容有出入，以英文版为准。

> **免责声明：** 这是一个持续快速迭代的个人源码可用项目。不提供任何担保、SLA，也不保证稳定性、安全性或向后兼容性。请自行承担使用风险。

## 实机演示

### 01 · 全局任务模式与跨厂商 P0 审计闭环

在对话里一句话说清目标，主窗口自动拆解任务、拉起共享记忆的子窗口并行开发，并通过跨厂商审计拦截真实 P0 问题、自动返工，直到测试与检查全绿才准交付。

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/01-global-task-mode-auto-loop.gif"><img src="../landing/media/01-global-task-mode-auto-loop.gif" width="100%" alt="全局任务模式与跨厂商 P0 审计闭环" /></a>
</p>

### 02 · 多服务器 7 天额度自动均衡

自动扫描多台服务器与多账号（甚至单台机器多个系统用户）的实时 7 天额度，将授权拓扑记录在项目身份中，把新任务自动派发到负载最低的机器，告别手工切号倒腾。

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/02-multi-server-7d-quota-balance.gif"><img src="../landing/media/02-multi-server-7d-quota-balance.gif" width="100%" alt="多服务器 7 天额度自动均衡" /></a>
</p>

### 03 · 手机优先指挥中心：看对话与任务 → Remote Computer Use (RCU) → 4K 远桌

彻底摆脱工位束缚：(1) 一眼看完所有机器上的全部对话与任务，(2) 随时随地派活并调用 **Remote Computer Use（RCU 远程 AI 控机）**，(3) 需要人工操作真机界面时按需拉起内建免费 4K 远程桌面（`AIDesk`）。

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/03-phone-first-4k-rd-ocu.gif"><img src="../landing/media/03-phone-first-4k-rd-ocu.gif" width="100%" alt="手机优先指挥中心：看对话与任务、派活审批、4K 远程桌面" /></a>
</p>

## 为什么选择 IM.codes：解决 7 个每天都会遇到的工程痛点

每天同时维护多个仓库、服务器与 AI Agent 时，普通聊天套壳和 SSH 终端很快就会失控。下面 7 个高频痛点，IM.codes 在同一座工作台里一次解决——编程、运维、Office 文档与桌面自动化全部通用：

### 1. 并行 5–10 个项目，变成 30 个混乱的终端与聊天窗口
**解法：** 在对话里说出目标，**主窗口（Brain）**会自动读取上下文、拆解任务，并创建或复用**共享实时记忆的一等子窗口**（绝非失忆的一次性黑盒 sub-agent）并行开发与互审。**全局任务模式**作为跨机器的实时进度与监督看板，配合**跨服务器聚合工作台**把常用项目汇总到同一视图（**谁在跑、谁卡住、谁干完一眼看清**）。可拖拽标签页、原生 **Split View 分屏**（同屏实时指挥 Executor 与 Auditor），以及跨端同步的**可固定侧栏面板**（文件浏览器、Git Diff、Issues/PR/CI 仓库看板、子会话窗口），让所有项目井然有序。

### 2. 记忆孤岛、压缩失忆与跨机交接痛苦
**解法：** IM.codes 只将最终 `assistant.text` 提炼为结构化 **问题 → 解决方案** 记忆（拒绝噪音日志），配合本地多语言向量与服务端 `pgvector` 自动召回，并以可见记忆卡片（召回原因、相关度、召回次数、最近使用时间）自动同步到**主窗口、子窗口、跨项目、跨服务器与跨模型供应商**——可选个人云端同步与工作区级共享上下文。**四级系统级规范身份提示词**（用户 / 项目 / 会话 / 任务对，不压缩、不可忽略），推荐“一个主对话专注一个项目”。支持 **`/handoff`** 秒清上下文无缝交接（比压缩更快）、**BYOK 一键导入**、对话式安装 MCP 与 `npx skills add`。Agent 还能直接读取**跨机聊天记录**（支持同项目或跨项目）实现秒级同步与无缝交接，配合消息置顶锁定关键决策。

### 3. 服务器、Agent 彼此孤立，7 天额度分配不均
**解法：** 原生打通本机与跨服协作：**`imcodes send`** 用于向**本机**任意窗口派发消息，支持 `--callback` / `--callback-meta` / `--callback-doc` 异步回调外部系统（`--reply` 仅用于内部受管会话），跨服务器通信则通过 **`collab_send`** 完成——内置熔断保护，让不同机器上的 Agent 直接互派评审、构建与修复任务。**7 天额度自动均衡**与可配置的**执行池故障切换**会在触发限额时自动把任务分流到 18+ 原生 SDK 接入中的其他账号与模型——任意厂商一键切换像换加油站一样容易，彻底告别单一厂商锁定，并让任意小电脑/云主机持续跑通 **Remote Computer Use (RCU)** 远程控机；**即使只有一台机器**，也可以开多个系统用户登录不同账号，当作多个独立服务器节点自动平衡额度。配合 **Script 会话**与内建时区感知 **Cron** 定时任务（`cron_create` / `cron_list` / `cron_update` / `cron_delete` 及 `cron_*_self`）：AI 可自主创建/关闭巡检任务，多阶段长任务自动挂监督心跳防卡壳，发完任务即可放心去睡觉。

### 4. AI 自己批改自己作业，以及多任务在共享测试机上互相踩踏
**解法：** 旗舰 Brain 将目标拆解为有依赖关系的简报与编号 `[ ][ ]` 清单（`pair_create`、`pair_task_update`），在隔离的 **git worktree** 中派发跨厂商 **`Executor × Auditor`** 配对循环，按结构化 `PASS` / `REWORK` 裁决（`pair_verdict`）收敛至测试与 CI 全绿。**推荐省心组合：** 主控 Brain 用旗舰模型（如 **Antigravity** 或 **Claude**），搭配跨厂商 **Codex** 独立审计（遇到过度保守卡住时 Brain 可临时换下/踢掉重派）——说完目标喝杯咖啡，让任务自动收敛交付。**共享资源锁**（`pair_resource_claim`）彻底避免多任务抢占同一台测试机、GPU 或目录。中小任务用 **Pair**，长周期大工程支持 **OpenSpec** 规格驱动，极难卡壳可用多模型 **Team** 圆桌讨论（`audit` / `review` / `discuss` / `brainstorm`，`@@all(config)`），并支持轮次级**监督执行**（`off` / `supervised` / `supervised_audit`）。

### 5. 跨机甚至跨太平洋同时控制 AI 与电脑
**解法：** **手机拥有桌面端全部完整功能，就是日常工作的核心，完全可以脱离电脑：** **(1)** 一眼看清所有机器上的全部对话与任务，**(2)** 随时通过自定义热词流式语音或文字派活与审批拍板（支持 **iOS 锁屏通知下拉一键「批准推荐」**），**(3)** 需要操作真机画面时按需拉起内建免费 **4K 远程桌面（`AIDesk` / `AIDesk.to`）**，支持触控手势、虚拟鼠标与**最多 16 台**多机桌面墙（截图展示 4 宫格）。与桌面、Web、iPad、**iPhone Duo / 折叠屏**双屏跨展全端实时同步，连 **Apple Watch** 也能作为腕上搭档查看未读数、收推送提醒并抬手语音派活。内网 Linux、Windows、macOS 机器通过轻量级 Rust 边缘端（`imcodes-edge`）注册为**受控节点**——无需公网 IP、VPN 或端口转发。在任意对话输入 `^` / `^^(nodeId)` 即可执行受限 `exec_remote`、直连/中继文件传输、**[Remote Computer Use（RCU 远程 AI 控机）](https://github.com/im4codes/remote-computer-use)** `computer_use_call`——已升级支持**原生系统 UI 树读取与多步批量动作**一次下发执行（远快于传统单步截屏点击；基于 Leo 的 [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use) MIT 演进）以及回环 CDP 浏览器自动化。`NAT1–NAT3` 优先直连 P2P，`NAT4` 自动回退中继。

### 6. 离开电脑后没法看代码、Git Diff 和 `localhost` 实时预览
**解法：** 手机与 Web 端内置完整**文件浏览器与 Git 变更**，支持目录树、上传/下载、聊天内本地图片缩略图与全屏灯箱、彩色 `+新增`/`-删除` Git Diff、语法高亮预览、HTML 安全渲染预览及 5 秒自动刷新。通过 **WebSocket 隧道 `localhost` 实时预览**（支持 HMR 热更新）在任意设备直接预览本地开发服务——无需公网域名或第三方穿透工具。内置 **TCP 端口转发**（`port_forward_*`）与**一键全群 OTA 守护进程升级**。

### 7. 记不住服务器 IP、运维手册散落各处、团队协作不敢放权
**解法：** 保存私有**主机别名**并在输入框通过 `;` / `;;(name)` 引用——跨设备同步并在带外解析，再也不用死记一堆 IP。内置 **云端文档 + ONLYOFFICE / Collabora Online（WOPI）双引擎 + DocBuilder**，在代码旁统一管理规范、运维手册与 AI Skills，输入 `&` 即可注入对话，也可让 Agent 通过 `cloud_docs` MCP 协作创建、转换与编辑 DOCX/XLSX/PPTX/Markdown（与写代码完全跑在同一套 AI 闭环上）。支持按个人或群组对团队开发机、受控节点、实时会话/子会话与云端文档进行细粒度 **`viewer` / `participant`** 实时协作（操作者标签清晰、支持一键撤销），私有分组将个人与家庭设备严格隔离。

## 近期重大更新（v1.2 · 2027-01）

- **微应用运行时与同步收藏夹（入口：右上角 `🌐` 本地网页预览 → 收藏夹）：** 所有跨端同步的本地预览书签（`local_preview_bookmarks_manage`）与微应用卡片均位于界面**右上角 `🌐`（本地网页预览）浏览器按钮 → 「收藏夹」**内（无独立顶层菜单）。支持守护进程托管 `127.0.0.1:18400–18999` 本地 Node.js 应用、实时健康绿/黄/红圆点、管理抽屉（概览 / 日志 / AI Schema / 启停重启 / 导出备份上限 4 MB / 卸载）、一键**部署到常驻服务器**（保留数据 + 失败自动回滚，受控节点除外）、`imcodes apps` CLI 与 `mini_apps_manage` MCP 工具。 **默认自带 AI 接入（无需单独要求）：** 每个由 AI 构建的微应用默认自动暴露本机回环 HTTP/JSON 接口与 `GET /api/schema` 给 IM.codes 自己的 AI（直接在聊天里读写操控），严禁在微应用 UI 内自建重复的嵌入式 AI 对话框或直连大模型 API 客户端。已安装微应用会**自动纳入大模型索引**——例如建好「**AI 记账**」后，以后任意新对话发一句 *「午饭 35 元记一笔」*，AI 就能自动读取 `/api/schema` 并通过本机 HTTP 接口记账。
- **一人集团（OPC 2.0）与参谋团：** 顶层**董事长办公室**、30 秒一键建集团向导、6 套行业蓝图与能力包、部门目录与负责人直达派单（`org_units_manage`）、**参谋团**（`advisory_council_manage`，`general_3` / `lightweight_1` 模板与盲投决策）以及工作流级视觉验收门禁。
- **记忆中心（4 页签）、三层重要记忆与知识挂载：** 统一 `memory_manage` 管理全局/组织/项目三层重要记忆（身份 + 重要记忆合并总预算 25,000 Tokens、常驻下限 4,000 Tokens）、异步四合一压缩治理、**四级身份防覆盖保护与 15 版历史差异对比/一键恢复**，以及**云文档三层知识挂载**（L0/L1 零 LLM 大纲 + L2 作用域混合 RAG）。
- **个人手机超级助理与实时音视频控机（Live Control）：** 多源收件箱（Android 只读增量短信/通知 + OTP 护盾、iOS 快捷指令 AppIntents 转发与附件）、反向手机动作引擎（**iOS < 26** 无 AlarmKit 时闹钟自动回退为高优先级提醒/日历），以及对话内实时音视频 **Live Control**（打断 barge-in、摄像头/屏幕共享、WebRTC P2P 直连 DataChannel、PC 桌面端本地采集）。

## 传统多窗口 vs IM.codes

| 对比维度 | 传统多窗口 AI 工具 | IM.codes |
|---|---|---|
| **窗口与进度** | 30+ 个终端标签和聊天窗散落各处，分不清谁卡住了 | 统一聚合工作台 + 跨机器 **全局任务模式** 实时总览看板 |
| **工作范围** | 仅限于写代码的聊天套壳 | 同一套闭环通用：**编程、服务器运维、Office 云文档（DOCX/XLSX/PPTX）、定时任务与桌面自动化** |
| **子窗口与记忆** | 失忆的一次性黑盒 sub-agent | 主窗口创建/复用**共享实时记忆的一等子窗口** + 四层抗压缩持久身份 |
| **额度与容灾** | 单账号刷爆周额度，其他机器闲着 | 多服多账号 **7 天额度自动均衡**（甚至单机多系统用户自动分摊） |
| **质量与审计** | 单个 AI 自说自话报完成，留下一堆 Bug | 跨厂商 **`Executor × Auditor`** P0 返工闭环（如 Antigravity/Claude 主控 + Codex 审计）全绿交付 |
| **离座协同** | 人被锁死在工位前，或折腾 VPN 与付费远桌 | **手机优先**：(1) 对话与任务 → (2) 派活审批 → (3) 按需开免费 **4K 远桌（`AIDesk`）** + **Remote Computer Use (RCU)** + Apple Watch |

## 界面截图

### 桌面端

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="../landing/imcodes-sidebar.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="../landing/imcodes0.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="../landing/imcodes1.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="../landing/imcodes2.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="../landing/imcodes-nodes.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="../landing/imcodes-clouddocs.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="../landing/imcodes3.png" width="49%" /></a>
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
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m0.png"><img src="../landing/imcodes-m0.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m1.png"><img src="../landing/imcodes-m1.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m2.png"><img src="../landing/imcodes-m2.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m3.png"><img src="../landing/imcodes-m3.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m4.png"><img src="../landing/imcodes-m4.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m5.png"><img src="../landing/imcodes-m5.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m6.png"><img src="../landing/imcodes-m6.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m7.png"><img src="../landing/imcodes-m7.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m8.png"><img src="../landing/imcodes-m8.png" width="32%" /></a>
</p>

### Apple Watch

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch1.png"><img src="../landing/imcodes-watch1.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch0.png"><img src="../landing/imcodes-watch0.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch2.png"><img src="../landing/imcodes-watch2.png" width="31%" /></a>
</p>

手表端支持快速查看会话状态、未读数、推送通知以及抬手语音快捷回复。

## 下载

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS、iPadOS 与 Apple Watch：** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424)（会话列表、未读数、推送通知与腕上快捷回复）
- **Web 版：** [app.im.codes](https://app.im.codes)
- **Android（最新 · R2 CDN）：** [APK（Google Play 版）](https://im.codes/api/downloads/latest/android-with-fcm) · [APK（无 Google 版）](https://im.codes/api/downloads/latest/android-without-fcm)
- **桌面端安装包（最新 · R2 CDN）：** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **历史版本：** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## 安装

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## 快速开始

> 你可以直接使用 `app.im.codes`（国内节点：[app.imcodes.cn](https://app.imcodes.cn)），也可以随时自行托管部署到自己的服务器上。

1. **日常办公/开发电脑（macOS / Windows / Linux）：** 直接下载安装 **桌面 App** 并登录，自动完成本机工作节点绑定，无需手敲命令。
2. **纯无头 Linux / 远端服务器：** 安装 CLI 后执行：

```bash
imcodes bind https://app.im.codes/bind/<api-key>
# 国内用户测试中继：imcodes bind https://app.imcodes.cn/bind/<api-key>
```

该命令会绑定机器、启动守护进程、注册系统服务，并将机器接入 Web/移动端工作台。完整教程见[在线使用手册](https://im.codes/guide/zh-CN.html)。

## 自托管部署

### 一键部署

在单台机器上同时部署服务端和守护进程，需要 Docker 以及已解析到该服务器的域名。

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

该命令会一步完成配置生成、启动 PostgreSQL + 服务端 + Caddy 自动 HTTPS、创建管理员账号并绑定本机守护进程，结束后会打印登录凭据。

接入更多开发机：

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
imcodes bind https://imc.example.com/bind/<api-key>
```

### 手动部署

如果需要手动配置：

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # 生成带随机密钥的 .env，并打印管理员密码
docker compose up -d
```

生成的 `docker-compose.yml` 已默认使用 `pgvector/pgvector:pg18` 作为 PostgreSQL 镜像。

打开 `https://your-domain`，使用 `admin` 和打印的密码登录，再通过 `imcodes bind` 绑定你的开发机。

## Windows

Windows 提供原生支持，无需 WSL。通过原生 SDK 与 ACP 协议直连 18+ 主流 AI 引擎，即开即用。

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

也可以在 Web 工作台中发起远程升级。

### 故障排查（Windows）

如果自动升级后守护进程停止，请重建启动链：

```cmd
imcodes repair-watchdog
```

该命令会按当前 Node.js 和 imcodes 路径重写 watchdog 脚本与计划任务。切换 Node.js 版本（nvm、fnm）或升级后无法自启时需要运行。

如果升级后提示 `imcodes` 不是内部或外部命令，可能是 npm 全局目录不在 PATH 中。查看路径：

```cmd
npm prefix -g
```

复制输出路径并加入 PATH：

```cmd
setx PATH "<npm-prefix-path>;%PATH%"
```

然后打开一个**新的**终端窗口。

查看守护进程 watchdog 错误日志：

```
%USERPROFILE%\.imcodes\watchdog.log
```

## 架构与自动化参考

```
你（浏览器 / 桌面端 / 手机端 / Apple Watch）
        ↓ WebSocket
Server（自托管 + pgvector + 云端文档）
        ↓ WebSocket
Daemon（开发机）  |  imcodes-edge（内网受控节点 / 可选 AIKVMbox）
        ↓ 原生 SDK / ACP 协议 / 托管 MCP
AI Agent（Claude Code / Codex / Antigravity CLI / Qwen / Cursor / Copilot / OpenCode 等）
        ↔ imcodes send / collab_send（Agent 间与跨服通信）
```

- **守护进程与边缘端：** 开发机运行轻量 Node.js 守护进程，通过**原生 SDK 与 ACP 协议**直连 Claude Code SDK、Codex SDK、Antigravity CLI `agy-sdk`、Qwen、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy 等 18+ 主流 AI 引擎，即开即用。内网受控节点运行 `imcodes-edge`，提供受限远程执行、文件传输、Computer Use 与 4K 远程桌面。一切数据都留在你的基础设施里。
- **托管 MCP 工具面：** 向受支持的 SDK/ACP 供应商暴露运行时绑定作用域的 stdio MCP，Agent 无法伪造会话、项目、用户或服务器身份。涵盖 **记忆**（`search_memory`、`list_memory_summaries`、`get_memory_sources`、`save_observation`、`save_preference`）、**Task Pairs 与执行池**（`pair_create`、`pair_dispatch`、`pair_verdict`、`pair_close`、`pair_task_update`、`pair_resource_claim`、`execution_pool_get` / `execution_pool_set`）、**受控节点与 Computer Use**（`list_machines`、`exec_remote`、`send_file_to_machine`、`fetch_file_from_machine`、`computer_use_docs`、`computer_use_call`）、**云端文档**（`cloud_docs`）、**通信**（`send_list_targets`、`send_im_message` / `collab_send`）、**定时任务**（`cron_create`、`cron_list`、`cron_update`、`cron_delete`、`cron_*_self`）、**别名与置顶**（`resolve_alias`、`save_alias`、置顶、语音热词）、**能力管理**（`capability_*`）以及 **P2P 端口转发**（`p2p_*`、`port_forward_*`、`local_preview_bookmarks_manage`、`mini_apps_manage`、`org_units_manage`、`advisory_council_manage`、`memory_manage`、`mobile_action_trigger`、`mobile_calendar_manage`、`mobile_alarm_manage`）。UI 实时显示各供应商就绪状态与脱敏后的近期工具调用。
- **Agent 间通信与脚本自动化（`imcodes send`）：** 在任意 Agent 或 `script` 会话中调用 `imcodes send`，向**本机**任意窗口派发消息（跨服务器请用 `collab_send`），把日志监控、Webhook、运维脚本、机器人和 CI 告警直接接进 Agent（内置深度、频率和广播熔断限制）。输入框快捷符号：`@` 选项目文件、`@@` 触发 Team 讨论（`@@all(config)` / `@@all+`）、`;` 插入私有别名、`^` 选受控节点、`&` 选云端文档。

```bash
# 内部受管会话之间互回（--reply 需处于受管会话 IMCODES_SESSION）
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"

# 外部系统接入（GitHub PR/Issue、CI 告警、机器人异步回调）
imcodes send "Claude" "main 分支 CI 失败，请排查 /tmp/ci.log 并修复" \
  --callback https://hooks.example.com/imcodes-result \
  --callback-meta '{"pr":42,"repo":"app"}' \
  --callback-doc @/etc/imcodes/ci-callback-api.md
```

> **提示：** `--reply` 仅用于内部受管会话之间回传；外部系统异步回传请统一使用 `--callback <url>`、`--callback-meta <json>` 与 `--callback-doc <文本或@文件>`。高频回调接口文档建议放入会话身份文件以复用提示词缓存、节省 Token。

```python
# monitor.py — 在 script 会话中监听日志，发现错误自动唤醒 Agent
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

### 国际化

支持 7 种语言：English、简体中文、繁體中文、Español、Русский、日本語、한국어。侧栏底部随时切换，所有用户可见文案均使用 i18n 键管理。

### IM.codes 不是什么

- 不是又一个 AI IDE
- 不只是聊天套壳
- 不只是远程终端客户端
- 不是用来替代 Claude Code、Codex、Antigravity CLI 或 Qwen 的
- 它是围绕它们的通信、记忆、互审与控制层

## 可选硬件扩展：AIKVM（约 $15 AIKVMbox）

当目标电脑未开机、系统崩溃或需要进 BIOS 重装系统，软件 Agent 无法触达操作系统时，可将 **AIKVMbox**（~$15 参考 DIY 硬件：二手玩客云 Amlogic S805 + MS2109 HDMI 采集卡）作为**可选硬件扩展**接入 `imcodes-edge`，变身 BIOS 级 AI 与人工 IP-KVM —— **Powered by IM.codes**。官网：[AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · 独立展示仓：[im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk) · [im4codes/remote-computer-use](https://github.com/im4codes/remote-computer-use)。

- **WebRTC P2P/TURN 与最高 60Hz 采集：** 声明 `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1`，视频与键鼠零 HTTP/WS 中转，支持 MJPEG 自动回退与恢复。采集卡原生最高支持 **60Hz**（`1080p`/`720p`）：P2P 直连不设人为帧率上限，TURN 中继按 `relayBitrateCapBps` 带宽自适应。
- **USB OTG HID、虚拟介质（MSD）与 ATX：** USB OTG HID / CH9329 键鼠模拟，支持本地上传或远程 URL 拉取挂载 ISO 实现 BIOS 级重装系统；原生 `/dev/gpiochipN` ATX 开关机控制并自动兼容 One-KVM SQLite 配置；支持 **7 级硬件序列号自动命名**以区分多台 `AIKVMbox`。
- **免驱 AI 桥接与跨系统键位映射：** `crates/imcodes-aikvm-bridge/` 走 Windows CDC-ACM 串口，暴露 UI 树读取与绕过输入法的 `OP_TYPE_TEXT`（自动回退 USB HID），支持目标系统自动识别与按机记忆 `macOS ↔ Windows/macOS/Linux` 键位映射。在支持 USB 串口桥接的 Windows 目标机上，单段文本粘贴会自动写入目标剪贴板并发送 `Ctrl+V`（多段文本或旧版省略该字段的请求不走剪贴板）；不支持时自动回退串口文本输入或**纯 HID Unicode / 中文输入**。
- **运维与控制台体验：** 终端自动跳过首次开机改密向导直达 root shell，固定单行状态栏完整保留画面高度，兼容 One-KVM v2、PiKVM `kvmd`、NanoKVM、JetKVM 等多后端，提供 `scripts/aikvm-lan-provision.mjs` 局域网一键配网脚本。

### 核心规格一览（`AIKVMbox`）

| 规格项 | 亮点 |
|---|---|
| **分辨率与帧率** | **`1080p · Up to 60 FPS`** — WebRTC P2P 直连不限帧，中继按带宽自适应 |
| **视频串流** | **`Hardware H.264`** — 低延迟硬件编码，支持 MJPEG 自动回退与恢复 |
| **参考硬件** | **`~$15 AIKVMbox`** — BIOS 级控制、虚拟 ISO 介质、ATX 电源与 USB HID |
| **二进制体积** | **`7.5 MB`** — 单一静态可执行文件，零系统依赖，即插即用 |

*说明：采集卡原生最高支持 **60Hz**（`1080p`/`720p`）；实际帧率因硬件平台（ARMv7 / ARM64 / x86）而异。*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="AIKVMbox 1920x1080 H.264 V4L2 M2M 控制画面" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="虚拟介质 MSD ISO 挂载界面" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="AIKVM 拓扑图" /></a>
</p>

### 参考硬件清单 BOM（约 $15，二手参考价）

| 部件 | 规格 / 作用 | 预估成本 |
|---|---|---|
| OneCloud（玩客云） | Amlogic S805 · 1GB 内存 · 8GB eMMC · 千兆网口 | ~$4–8（¥20–50） |
| MS2109 HDMI→USB | 1080p HDMI 视频采集棒 | ~$5–6（¥30–40） |
| 线材与 ATX（可选） | USB-A 双公头 OTG、HDMI、网线、可选 GPIO ATX | ~$3–5 |

### 开源 KVM 参考项目与合规声明

| 项目 | Stars | 许可证 | 角色说明 |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | 玩客云 IP-KVM 生态标杆（`docs.one-kvm.cn`） |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | 树莓派 IP-KVM 生态（`kvmd`，`pikvm.org`） |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | 低成本 RISC-V SG2002 IP-KVM（`wiki.sipeed.com/nanokvm`） |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | Go + WebRTC H.264 IP-KVM（`jetkvm.com`） |

> **许可证合规声明：** IM.codes 采用 **BSL 1.1** 授权。上述项目仅用于生态致敬、方案对比与协议互操作说明，**未将任何 GPL/AGPL 源码复制进入 IM.codes**。

## 环境要求

- macOS、Linux 或 Windows（无需 WSL；执行 `irm https://im.codes/install.ps1 | iex`，备选 `npm install -g imcodes`）
- Node.js >= 22
- **原生 SDK 与 ACP 协议直连**，跨 18+ 主流 AI 引擎即开即用。
- 至少安装一个 AI Agent：[Claude Code](https://github.com/anthropics/claude-code)、[Codex](https://github.com/openai/codex)、Antigravity CLI、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code 或 CodeBuddy

## 关于

这是一个个人项目，也是我每天自举研发的主力工作台。一开始是用 [Claude Code](https://github.com/anthropics/claude-code) 起步的；现在完全靠 Antigravity 和 [Codex](https://github.com/openai/codex) 持续开发和交付。再见了 Claude，永远不见。

## 免责声明

IM.codes 是一个独立源码可用（source-available）项目，与 Anthropic、OpenAI、Google、Alibaba 以及本文提到的其他公司不存在附庸、背书或赞助关系。所有产品名、商标和注册商标均归其各自所有者所有。

## 许可证

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [商业授权说明](../COMMERCIAL-LICENSE.md) | [第三方组件声明](../THIRD_PARTY_NOTICES.md)

- **非生产使用与个人生产使用：** 在保留版权/授权声明并遵守商标限制的前提下，非生产环境评估/测试/开发、复制、修改与合规再分发对任意规模组织均免费；自然人在个人设备/服务器上用于个人开发、学习、研究或个人自托管的个人使用永久免费（非组织集中部署或跨团队共享，且不用于第三方托管/SaaS/白标商业服务），不受雇主规模限制。
- **小型团队内部生产使用：** 仅当按法律实体、所有关联企业/子公司及所有部署实例**合并计算**同时满足活跃用户/席位 **<= 5 人**且组织总人数 **<= 50 人**时，内部生产使用才属于附加使用授权的免费范围。
- **超出附加授权范围（需商业授权）：** 在开源转换日前，合计超过任一阈值（如 `6/50` 或 `5/51`）的内部生产使用，或向第三方提供托管服务、多租户 SaaS、白标转售的生产使用（即使仅有 1 人），均**不属于**附加生产使用授权范围，请联系 `support@im.codes` 获取商业授权。
- **开源转换：** 每个版本公开发布满 4 年后自动转为 [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)（本版本转换日期为 `2030-11-26`）。
- **历史版本：** 在采用 Business Source License 1.1 之前发布的 IM.codes 版本，就那些特定的历史提交而言仍适用 MIT 许可证。

© 2026 [IM.codes](https://im.codes)
