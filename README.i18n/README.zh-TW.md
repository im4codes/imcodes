# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

**自託管、源碼可用、零廠商綁定的 AI Force 工作台：跨廠商 Task Pairs 與執行池、內網穿透受控節點與 Computer Use、內建 4K 遠端桌面、雲端文件 + ONLYOFFICE，以及電腦/桌面即時團隊協作。**

> 別再只和一個 AI 對話，指揮一整支 AI Force。<br>
> 一座工作台，調遣所有模型與機器。<br>
> — IM.codes

IM.codes 將 AI Agent、遠端電腦與團隊文件統一至同一座即時工作台。**自託管、源碼可用（[BSL 1.1](#授權條款)）、零廠商綁定** —— 記憶、程式碼、文件與工具都在自己手裡，任何模型與供應商隨時自由切換（[Claude Code](https://github.com/anthropics/claude-code)、[Codex](https://github.com/openai/codex)、Antigravity CLI、[OpenClaw](https://openclaw.com)、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy 等）。

> **說明：** 本文件是繁體中文翻譯版。**英文 README（`../README.md`）是規範版本。** 若內容有出入，以英文版為準。

## 核心支柱總覽

| 核心支柱 | 解決什麼問題 |
|---|---|
| **Task Pairs 與跨廠商執行池（Pair）** | 旗艦 Brain 拆解需求為相依 Brief 與編號清單，從跨廠商執行池調度隔離的 `Executor × Auditor` 配對（原生 Split View），消除單一模型盲點，跨供應商分散使用量、遇限額依執行池設定切換，透過結構化 `PASS` / `REWORK` 收斂。 |
| **受控節點與 AI Computer Use（OCU）** | 無需公網 IP、VPN 或連接埠轉發，將內網 Linux、Windows、macOS 機器接入為 AI 可操作節點；支援有作用域的 `exec_remote`、直連/中繼檔案傳輸及 `computer_use_call` 型別化 GUI/CDP 瀏覽器自動化（`^^(nodeId)`）。 |
| **內建 4K 遠端桌面（`AIDesk`）× `AIKVM`** | 直接內建於 IM.codes，在授權範圍內免費使用。瀏覽器或手機隨時連線 Windows、macOS、Linux 桌面（多機桌面牆最多 **16** 台），並配合 **AIKVM（~$15 AIKVMbox）** 覆蓋 BIOS→OS 全鏈路控機。 |
| **AIKVM（約 $15 AIKVMbox IP-KVM）** | 基於約 $15 **AIKVMbox**（參考硬體：二手玩客雲 + MS2109 擷取卡）與 `imcodes-edge` 的 BIOS 級 AI 與人工 IP-KVM：支援 `V4L2 M2M` H.264 硬編及 MJPEG 回退、Virtual Media (MSD)、ATX GPIO、免驅 CDC-ACM `imcodes-aikvm-bridge` 及多後端相容。獨立倉：[aikvm](https://github.com/im4codes/aikvm) · [aidesk](https://github.com/im4codes/aidesk)。 |
| **雲端文件與協作編輯（ONLYOFFICE）** | 內建雲端文件 + ONLYOFFICE + DocBuilder。統一存放規範、Runbook 與 AI Skills，以 `&` 選擇器直接注入對話，協作建立、轉換、編輯與分享 DOCX/XLSX/PPTX/Markdown。 |
| **電腦/桌面即時協作** | 依個人或群組在團隊開發機、受控節點、即時會話/子會話與雲端文件上即時協作（`viewer` 或 `participant`），支援一鍵撤銷；私有群組可將個人與家庭設備徹底隔離。 |
| **三螢幕協同與 iPhone Duo** | 桌面、平板、**iPhone Duo / 摺疊螢幕雙螢幕**、手機與 Apple Watch 無縫銜接，標籤與面板跨端同步。 |

## 截圖展示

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

### iPhone Duo / 摺疊螢幕

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo1.png"><img src="../landing/imcodes-duo1.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo2.png"><img src="../landing/imcodes-duo2.png" width="48%" /></a>
</p>

### 手機端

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

手錶支援會話快速檢視、未讀計數、推播通知，以及直接在手腕上快捷回覆。

## Task Pairs 與跨廠商執行池

不再把希望寄託在單一對話視窗的單一模型輸出，而是像工程團隊一樣調度一整支 AI Force。

- **Brain 拆解與相依管理。** 旗艦 Brain 將需求拆解為帶相依關係的 Brief 與編號 `[ ][ ]` 清單（`pair_create`、`pair_task_update`），在隔離的 git worktree 或任務目錄中並行推進。
- **跨廠商執行池。** 在 Claude Code、Codex、Antigravity CLI、Qwen 等之間混編旗艦與次主力模型，交叉補齊單一模型盲點，並跨供應商分散使用量、遇限額依執行池設定切換。
- **原生 Split View（Executor × Auditor）。** 左側實作、右側稽核即時同螢幕可見，配合即時清單勾選與結構化 `PASS` / `REWORK` 收斂（`pair_verdict`）。
- **Global Task Mode 與零綁定。** 跨伺服器編排多階段任務流水線，隨時自由切換模型與供應商。

## 受控節點與內建 4K 遠端桌面（`AIDesk` × `AIKVM`）

把內網 Linux、Windows 和 macOS 電腦變成 AI 可直接操作、人類隨時可接管的節點——無需公網 IP、VPN 或連接埠轉發。**AIDesk**（OS 層 4K 遠桌）與緊接在後的 **AIKVM**（BIOS 層 `~$15 AIKVMbox`）配合，覆蓋從 BIOS 救援到桌面自動化的全鏈路控機。

- **一支 AI Force，掌控多台機器。** 輸入 `^`（或 `^^(nodeId)`）即可在對話中指定目標機器，執行有作用域的 `exec_remote` 命令、直連/中繼傳輸檔案，並透過 `computer_use_call` 與 [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use)（Leo, MIT）操作桌面軟體或 CDP 瀏覽器。
- **內建 4K 遠端桌面。** 從瀏覽器或手機直接開啟 Windows、macOS、Linux 遠端桌面，支援觸控手勢、虛擬滑鼠與畫質切換。
- **多主機桌面牆（最多 16 台）。** 同螢幕並發監看與切換多達 16 台主機畫面（截圖示範 4 機分屏），關鍵時刻人類始終握有最高控制權。
- **權限隔離，隨時撤銷。** 每台節點使用獨立憑證，不混入一般會話清單，權限可一鍵關閉或撤銷。

## AIKVM — BIOS 級 IP-KVM（約 $15 AIKVMbox）

將約 $15 的 **AIKVMbox**（參考硬體：二手 Amlogic S805 + MS2109 HDMI 擷取卡）變為由 `imcodes-edge` 管理的 BIOS 級 AI 與人工 IP-KVM 節點（**Powered by IM.codes**）。獨立展示倉庫：[im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk)。

- **WebRTC P2P/TURN 與最高 60Hz 擷取：** 宣告 `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1`，零 HTTP/WS 視訊或鍵鼠中轉，複用標準畫質選單、幀率偏好與 `relayBitrateCapBps` 中轉頻寬控流（附 MJPEG 自動回退與退避恢復）。擷取卡原生支援最高 **60Hz**（`1080p`/`720p`）：直連不設人為幀率上限，中轉按頻寬控流。
- **USB OTG HID、虛擬媒體 (MSD) 與 ATX：** 支援 USB OTG HID / CH9329 鍵鼠、映像上傳或遠端 URL 拉取掛載，原生 `/dev/gpiochipN` ATX 電源控制並自動相容讀取既有 One-KVM SQLite 設定，支援 **7 級硬體序號自動命名綁定**以區分多台 `AIKVMbox`。
- **免驅 AI 序列橋與跨系統鍵位：** `crates/imcodes-aikvm-bridge/` 透過 Windows CDC-ACM 序列埠提供 UI 樹擷取與繞過中文輸入法的 `OP_TYPE_TEXT`（無橋接自動回退 USB HID），並支援被控機系統自動偵測 / 手動按機記憶及 `macOS ↔ Windows/macOS/Linux` 鍵位對齊。
- **維運與主控台體驗：** 終端跳過首次設密精靈直接進 root Shell（唯讀識別 Armbian 鉤子），固定單行狀態列不擠佔畫面高度；相容 One-KVM v2、PiKVM（`kvmd`）、NanoKVM 與 JetKVM 介面卡，附 `scripts/aikvm-lan-provision.mjs`。

### 實測管線基準（真實 `AIKVMbox` 硬體）

靜態 musl ARMv7 單檔（**7.5 MB**，零系統 `.so` 依賴；未引入 `libyuv`），`1920×1080` MJPG 4:2:2 → `/dev/video0` Meson V4L2 M2M 硬編 H.264：

| 指標 | 實測結果 |
|---|---:|
| `decode_ms`（1080p 單核） | **49.0–67.4 ms**（4 核約 12–17 ms/幀，`libjpeg-turbo` NEON） |
| `pack_ms`（YUV→NV12） | **16.3–23.8 ms** |
| `hw_ms`（Meson V4L2 M2M 硬編） | **19.0–21.4 ms** |
| 降幀 / CPU / 記憶體 | **0 降幀** · 約 15.5% CPU（61.9%/400%）· 活躍 **39.8 MB**（待機 **7.5 MB**） |

*說明：擷取卡原生支援最高 **60Hz**（`1080p`/`720p`）；直連不設人為幀率上限，TURN 中轉按頻寬控流（`relayBitrateCapBps`）。*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="AIKVMbox 1920x1080 H.264 V4L2 M2M 控制畫面" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="Virtual Media MSD 映像掛載介面" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="AIKVM 拓撲圖" /></a>
</p>

### 參考硬體清單（約 $15，二手參考價）

| 元件 | 規格 / 用途 | 參考價 |
|---|---|---|
| 玩客雲（OneCloud） | Amlogic S805 · 1GB RAM · 8GB eMMC · Gigabit 網路埠 | 約 $4–8 |
| MS2109 HDMI→USB | 1080p HDMI 視訊擷取棒 | 約 $5–6 |
| 線材與 ATX（選配） | USB 雙公線 OTG、HDMI 線、網路線、選配 GPIO ATX 電源線 | 約 $3–5 |

### 開源 KVM 引用與授權聲明

| 專案 | Stars | 授權 | 說明 |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | 玩客雲改造 IP-KVM 標竿（`docs.one-kvm.cn`） |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | 樹莓派 IP-KVM 生態（`kvmd`, `pikvm.org`） |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | 低價 RISC-V SG2002 IP-KVM（`wiki.sipeed.com/nanokvm`） |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | Go + WebRTC H.264 現代 IP-KVM（`jetkvm.com`） |

> **授權合規聲明：** IM.codes 採用 **BSL 1.1** 授權。上述開源專案僅用於生態致謝、方案比較與協定相容對接，**IM.codes 未拷貝任何 GPL/AGPL 原始碼**。

## 雲端文件與協作編輯

用內建雲端文件（ONLYOFFICE + DocBuilder）把專案規範、Runbook、架構說明和 AI Skills 與程式碼管理在一起。

- **`&` 選擇器一鍵注入對話。** 在輸入框輸入 `&` 即可選擇並注入任何雲端文件，SDK Agent 也能透過託管 `cloud_docs` MCP 工具列表、讀取、編輯、轉換與分享文件。
- **ONLYOFFICE + DocBuilder。** 線上協作編輯 DOCX、XLSX、PPTX 與 Markdown，支援格式轉換與團隊權限共享。

## 電腦、伺服器與桌面即時團隊協作

依個人或群組在團隊開發電腦、受控節點、即時會話、子會話與雲端文件上展開即時協作——如同在同一個專案上使用遠端桌面與結對程式設計——同時守住基礎設施控制權。

- **分級角色。** `viewer` 適合唯讀旁觀與審閱；`participant` 可在授權團隊開發機上即時結對協作、向覆蓋會話送出 prompt 或操作節點，協作訊息自動標註真人 actor。
- **一鍵撤銷與私有群組。** 隨時降級或撤銷協作權限，並透過私有群組將個人與家庭電腦與團隊協作工作空間徹底隔離。

## 下載

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS、iPadOS 與 Apple Watch：** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424)（支援手腕檢視會話列表、未讀計數與快捷回覆）
- **網頁版：** [app.im.codes](https://app.im.codes)
- **Android 最新版（R2 CDN）：** [APK（Google Play）](https://im.codes/api/downloads/latest/android-with-fcm) · [APK（無 Google 獨立版）](https://im.codes/api/downloads/latest/android-without-fcm)
- **桌面端安裝包最新版（R2 CDN）：** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **歷史版本：** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## 為什麼做這個

當你離開電腦時，大多數 coding-agent 工作流都會斷掉。agent 仍然在終端機裡運行，但繼續工作通常意味著 SSH、tmux attach、遠端桌面，或者只能等你回到電腦前。

這只是問題的一半。複雜 coding-agent 工作還需要更穩的判斷：單一模型容易陷入固定模式、漏掉問題，在困難任務上的輸出也可能不穩定。切換 provider 可以帶來新視角，但如果沒有共享上下文，也容易丟失前文和專案記憶。

[IM.codes](https://im.codes) 同時解決這兩類問題。它讓這些 session 在手機或網頁上始終可達：打開終端機、檢查檔案和 Git 變更、在其他裝置上預覽 localhost、在任務完成時收到通知、邀請另一個人進入同一 session 或 server，並繼續調度多個 agent。它也把下文的「共享代理上下文與記憶」和「跨模型稽核與團隊討論」連在一起：可持久召回的是已完成工作的摘要記憶，團隊討論則是在程式碼落地前進行的結構化跨模型審閱。它不能讓輸出完美，但能減少單一模型盲點，讓複雜工作在更多審閱下更容易收斂。

它不是另一個 AI IDE，也不是普通的遠端終端。它是圍繞終端型 coding agent 的訊息、記憶與審閱層。

## OpenSpec 自動交付

對於基於 OpenSpec 的變更，Auto Deliver 會把一個 change 目錄變成端到端的受監督交付執行：提案/規格審計、實作、驗證、團隊審計、自動模組打分、返工門控和可見的最終交接。

- **一鍵啟動變更流水線。** 從 transport 型 coding session 上啟動，IM.codes 會解析所屬主 session、鎖定 Team 通道防止衝突執行、讀取 `tasks.md`，並在 UI 中保持即時執行狀態。
- **實作前先做規格審計。** 可選的提案/規格 audit-repair 使用常規 Team 流程（預設 `audit>review>plan`），並讀取權威 JSON，而不是盲信聊天摘要。
- **按任務驅動實作循環。** daemon 會把聚焦的實作 prompt 送回同一 session，只處理該 OpenSpec 變更，追蹤 checked/unchecked 任務，並展示從專案 manifest 中發現的安全驗證命令候選。
- **自動模組打分。** 每輪審計都會對 `spec`、`tasks`、`implementation`、`tests`、`risk` 給出結構化評分，證據和摘要顯示在執行詳情裡，而不是埋在聊天文字中。
- **實作審計與返工門控。** 最終帶評分的 `PASS`、`REWORK` 或 `BLOCKED` 判定會決定執行是通過、在限制內繼續修復，還是需要人工決策。
- **失敗即回退，使用者保留最終控制權。** 審計輸出無效、時間/次數耗盡、人工干預、Team 狀態不相容或任務不可讀時，Auto Deliver 會要求人工輸入。它不會 stage、commit 或 push 程式碼。

## 協作編程

邀請協作者加入目前標籤頁、子 session 或團隊開發伺服器展開即時協作。`viewer` 適合唯讀 review；`participant` 可以在覆蓋範圍內的 session 中即時結對協作並送出 prompt。協作訊息會標註真人 actor，權限可在 UI 中降級或撤銷。

## 共享代理上下文與記憶

IM.codes 會持續把已完成的代理工作沉澱成可重用記憶，並在後續工作階段中自動回灌這些上下文。

- **保存的是問題 → 解決方案，不是日誌噪音。** 只有最終 `assistant.text` 會進入記憶；串流 delta、tool call、tool result 和中間噪音都會被排除。
- **個人記憶支援可選雲端同步。** 原始與處理後的記憶始終保留在本地；處理後的摘要可以按需同步到使用者級雲端池，在多台裝置之間共享。
- **企業共享上下文可查詢、可檢視。** 團隊可以把經驗發佈到 workspace/project 範圍，在 UI 中查詢、查看統計，而不是把上下文藏在不可見的 prompt 裡。這部分仍在持續開發中，還沒有經過完整的生產級測試。
- **多語言召回。** 本地語意搜尋與基於 pgvector 的伺服器召回使用多語言 embedding，可以跨中英日韓西俄等語言找到相關修復經驗。
- **按訊息與按工作階段啟動自動注入。** 相關歷史會在送出訊息前和 session 啟動時自動注入，並透過 timeline 卡片顯示召回內容、原因、相關性分數、召回次數和最後使用時間。
- **使用者可見、可控。** Shared Context UI 分離 raw events、processed summaries、cloud memory 和 enterprise memory，並提供查詢、預覽、archive/restore 與處理設定控制。

## 託管 MCP 工具

IM.codes 會向支援的 SDK 型 provider 暴露由 daemon 管理的 stdio MCP server。Agent 可以使用同一個執行時作用域內的工具面完成記憶、Task Pairs 與執行池編排、受控節點與 Computer Use（OCU）、雲端文件、agent 間訊息、定時調度、Capabilities 管理、私有別名、訊息置頂、語音熱詞及 P2P 連接埠轉發，而不需要接觸原始認證 token 或臨時 shell 命令。

- **記憶召回、來源與寫入。** `search_memory` 與 `list_memory_summaries` 在綁定命名空間中搜尋過往工作與緊湊摘要，`get_memory_sources` 將命中展開成來源片段；`save_observation` 與 `save_preference` 保存事實、決策與使用者偏好。
- **Task Pairs 與執行池。** `pair_create`、`pair_dispatch`、`pair_verdict`、`pair_close`、`pair_task_update` 以及 `execution_pool_get` / `execution_pool_set` 跨供應商協同獨立的 Executor × Auditor 配對流程。
- **受控節點與 AI Computer Use。** `list_machines`、`exec_remote`、`send_file_to_machine`、`fetch_file_from_machine`、`computer_use_docs` 和 `computer_use_call` 安全操作內網機器與桌面/瀏覽器自動化。
- **雲端文件與協同工具。** `cloud_docs` 支援列表、讀取、建立、轉換、編輯與分享 ONLYOFFICE / DocBuilder 文件，並配套私有別名（`resolve_alias`、`save_alias`）、Capability 管理（`capability_*`）、訊息置頂、語音熱詞與 P2P 連接埠轉發（`p2p_*`、`port_forward_*`）。
- **Agent 訊息與 Cron 調度。** `send_list_targets` 與 `send_im_message`（`send_message`）透過受保護的 `imcodes send` 管線協同兄弟會話；`cron_create`、`cron_list`、`cron_update`、`cron_delete`（及 `cron_*_self`）管理帶目標、過期時間與時區欄位的結構化排程任務。
- **執行時身份與維運可見性。** 工具呼叫在執行時綁定到目前 session、project、user 和 server，無法偽造路由或命名空間欄位；Shared Context UI 按託管 provider 展示就緒狀態、工具族閘門、降級原因與脫敏呼叫紀錄。

## 受監督執行與 Auto Audit

IM.codes 可用你自己的 supervisor 提示詞對支援的 agent session 做逐輪驅動 —— 每一輪 idle 邊界上結構化判定是 auto-continue、交還給你，還是觸發一次 audit 閉環，而不是讓你每輪手動打 "continue"。

- **按 session 設定 Auto 模式。** 可以為每個 session 單獨設定 `off`、`supervised` 或 `supervised_audit`，而不是對所有會話強制使用同一套策略。
- **在 idle 邊界做完成判定。** 當一輪完成後，IM.codes 會把結果判成 `complete`、`continue` 或 `ask_human`，並把後續 continue prompt 直接送回同一 session。
- **失敗即回退的自動化。** Auto supervision 會保持在 timeline/footer 中可見，使用結構化判定，並在逾時、輸出無效或配置錯誤時把控制權還給你，而不是默默猜測。
- **可選的 audit → rework 閉環。** 在 `supervised_audit` 中，已完成的回合可自動進入審計流程，並在交還控制權前把返工 brief 送回同一 session。
- **全域預設值 + 單 session 覆蓋。** 你可以先設定預設的 supervisor backend/model/timeout，再按需在某個 session 上覆蓋 backend/model/timeout、審計模式和自訂提示詞。
- **理解 IM.codes 原生工作流。** Auto supervision 會把 OpenSpec 工作流、團隊討論/評審流程，以及 `imcodes send` 式的 agent 協作視為正常下一步，而不是立即停下來要求人工介入。

## 功能

### 私有別名

儲存目前使用者專屬的可重用文字片段，在輸入框鍵入 `;` 搜尋，或直接插入 `;;(name)` 標記。訊息會保留可見標記，IM.codes 則在帶外解析並把實際值交給 agent。Agent 也能透過託管 MCP 工具建立、搜尋、編輯與解析別名；批次清單只公開中繼資料，避免一次呼叫把所有別名值送進模型上下文。

### 受控節點

註冊一台或多台電腦，輸入 `^` 選擇目標（或直接插入 `^^(name)`），獲授權的 agent 就能在選定的機器上執行任務。它可以執行有作用域的命令、傳輸單一檔案，並呼叫型別化 Computer Use 工具，適合在同一段對話中操作與協調一組電腦。執行能力由擁有者啟用並可隨時撤銷，每台節點使用獨立憑證，也不會混入一般 server/session 清單。下載連結會過期，但已下載的安裝套件可以保留並重複用來註冊多台機器。

### 內建 4K 遠端桌面

受支援的 **Windows、macOS 與 Linux** 受控節點與伺服器可直接向獲授權的擁有者與參與者提供瀏覽器及行動端即時 4K 遠端桌面——還支援多主機桌面牆，最多同時監看並切換 16 台主機（截圖示範 4 機分屏）。支援控制/觀看模式、顯示器與解析度/清晰度切換，也允許多名獲授權使用者協同檢視或操作；行動端提供觸控導覽與虛擬滑鼠，方便從手機或平板完整控制桌面。

遠端桌面會自動選擇最佳連線並在直連不可用時自動回退。權限可隨時撤銷，關鍵時刻人類始終擁有最終控制權。

### Computer Use 與瀏覽器自動化

受支援的 SDK agent 可透過型別化 Computer Use 工具控制桌面應用程式。跨平台桌面應用程式控制整合了 Leo（[iFurySt](https://github.com/iFurySt)）開發、採用 [MIT 授權](https://github.com/iFurySt/open-codex-computer-use/blob/main/LICENSE)的 [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use)；在此明確感謝該專案提供的這項整合能力。

瀏覽器自動化則是 IM.codes 獨立實作的功能，直接使用 Chrome DevTools Protocol（CDP）：agent 可開啟、檢查、導覽、點擊、填寫及執行頁面指令碼，預設回傳結構化文字，只在要求時附上螢幕截圖。託管瀏覽器也會公開僅限本機回環存取的 CDP 端點，讓本機 Python 或 Node 指令碼重用同一個瀏覽器實例處理複雜工作，不必再啟動另一個瀏覽器。

### 遠端終端機

可以從任意瀏覽器完整存取 agent 會話終端機——無需 SSH、VPN 或連接埠轉發。支援原始終端機模式（原生 CLI 體驗）與結構化聊天檢視（解析工具呼叫、thinking block 和串流輸出）之間切換。即時 PTY 串流以 12fps 更新，沒有訊息則數限制。

### 檔案瀏覽與 Git 變更

用樹狀結構瀏覽專案檔案。可以從任意裝置上傳檔案、圖片和照片，也可以直接從伺服器下載檔案。Changes 標籤頁顯示 git status，並給出每個檔案彩色的 `+新增` / `-刪除` 行數。點擊檔案可開啟懸浮預覽視窗，支援語法高亮、diff 檢視、HTML 快速渲染預覽和每 5 秒自動重新整理。聊天裡解析到的本地檔案連結也有快捷操作：HTML 檔案可開啟安全渲染預覽，本地圖片路徑會直接原地顯示縮圖，點擊後懸浮放大。檔案瀏覽器還可以固定到側邊欄，並自動跟隨目前活動分頁的專案目錄。

### 本地 Web 預覽

可以在手機、平板或遠端瀏覽器上預覽你本機的開發伺服器，而無需部署。daemon 會透過安全的 WebSocket 隧道把 `localhost` 流量代理到伺服器。HTML 重寫和執行時修補會處理 URL 對映，使連結、fetch 和 WebSocket 都能正常運作。支援透過 WebSocket 隧道實現 HMR / 熱更新。不需要公開 URL，也不依賴第三方隧道——流量只在你自己的 IM.codes 伺服器中轉。

### 行動端、手錶與通知

完整支援行動端，包含生物辨識認證與推播通知。Shell 會話在手機上也支援互動式鍵盤輸入（類似 SSH）。子會話預覽卡始終顯示最新訊息。Toast 通知可直接跳轉到對應會話。Apple Watch 支援會話快速檢視、未讀計數和快捷回覆。

### OpenSpec 自動交付

用結構化流水線交付一個規格驅動變更：提案/規格審計、實作 prompt、manifest 感知的驗證建議、團隊審計/返工、對 spec/tasks/implementation/tests/risk 的自動模組打分，以及失敗即回退的最終交接。執行條會顯示階段進度、任務數、審計輪次、證據和終止原因，避免自動化變成不可見的後台代理。

### 協作編程

在即時 session 中與隊友一起進行 pair programming 即時協作，或邀請多人進入有作用域的開發機/server 工作區，並用 viewer/participant 區分權限。

### 跨模型稽核與團隊討論

單一模型的輸出不應被盲目信任。團隊討論讓多個 agent——跨不同 provider 和思維風格——在寫程式之前就對同一程式碼庫進行協作分析。每輪遵循可自訂的多階段流程，每個 agent 讀取所有前序貢獻並在此基礎上輸出。不同模型捕獲不同類別的問題：一個發現競態條件，另一個指出遺漏的 migration，第三個質疑 API 設計。這種跨 provider 交叉審查能在實作前發現單一模型常漏掉的問題，減少返工。

內建模式包括 `audit`（結構化 audit → review → plan 流水線）、`review`、`discuss` 和 `brainstorm`，也可以自訂階段序列。側邊欄中的環形進度條會顯示 round / hop 完成情況。支援 Claude Code、Codex、Antigravity CLI 和 Qwen，也相容帶 sandbox 的 agent。透過 `@@all(config)` 或 UI 設定參與者、輪次、模式和團隊設定。

### 串流 Transport Agents

為 15+ 種 CLI 與 SDK/transport 型 agent 提供原生串流輸出支援——涵蓋 [Claude Code SDK](https://github.com/anthropics/claude-agent-sdk-typescript)、[Codex SDK](https://github.com/openai/codex/tree/main/sdk/typescript)、Antigravity CLI（`agy-sdk`）、[OpenClaw](https://openclaw.com)、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes ACP、Pi、Muse Code 與 CodeBuddy。Transport 型 agent 透過網路協定、ACP 或本地 SDK 連線，而不是依賴終端機抓取，從而提供結構化事件流、即時 delta 更新、工具呼叫追蹤與會話恢復。

> **OpenClaw 說明：** `imcodes connect openclaw` 目前只在 macOS 上驗證過。

### 託管 MCP 工具面

支援的 SDK 與 ACP provider 會自動獲得執行時作用域的 IM.codes 託管 MCP 工具面，涵蓋記憶（搜尋、摘要、來源展開、觀察與偏好寫入）、Task Pairs 與執行池、受控節點與 AI Computer Use（OCU）、雲端文件（`cloud_docs`）、Agent 訊息（`send_im_message` / `send_list_targets`）、Cron 排程（`cron_*`）、Capabilities、私有別名、訊息置頂、語音熱詞及 P2P 連接埠轉發。UI 會按 provider 回報 ready/degraded 狀態，讓你清楚每個模型實際可用的工具族。

### Agent 到 Agent 通訊

agent 可以透過 `imcodes send` 直接互相發送訊息。一個會話中的 agent 可以請求另一個兄弟會話去 review 程式碼、跑測試或協同處理任務——無需使用者手動中轉。支援按 label、session 名或 agent 類型解析目標。`--reply` 參數會要求對方自動把結果發回。內建防濫用保護：深度限制、速率限制與廣播上限。

同一條通路也透過 MCP 暴露給 SDK 型 agent：`send_list_targets` 發現有效兄弟目標，`send_message` 發送有作用域的文字、檔案引用、回覆請求或廣播，同時不會暴露原始路由憑證。

```bash
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"
```

除了 agent-to-agent 聊天，你還可以使用 `script` 會話建構自訂自動化。一個執行在 script 會話中的 Python 指令碼可以呼叫 `imcodes send`，根據任意外部事件觸發 agent：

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

適用情境包括：日誌監控自動修復、Webhook 觸發程式碼審查、CI 失敗自動診斷、定時資料管線檢查，以及需要把結果寫入指定檔案供人工審批的自訂工作流。

### @ 選擇器——智慧 Agent 與檔案選擇

輸入 `@` 搜尋專案檔案，輸入 `@@` 選擇 agent 用於團隊分發。`@@all(config)` 會按照目前會話儲存的團隊設定（模式、輪數、參與者）發送給所有已設定 agent。透過 `@@all+` 可以自訂輪數。前端只負責選擇，具體展開由 daemon 透過結構化 WS 路由完成。

### 多伺服器、多會話管理

你可以把多台開發機接到同一個面板裡。每台機器執行一個輕量 daemon，透過 tmux 管理本地 agent 會話。你可以在一個介面裡檢視所有 server 和 session，並即時啟動、停止、重啟或切換。Sub-session 允許你在執行中的主會話內部再啟動更多 agent 來並行處理任務。支援可拖曳分頁、釘選與右鍵選單。

### Discord 風格側邊欄

支援 server 圖示列快速切換伺服器。階層式會話樹支援摺疊 sub-session、未讀訊息徽章，以及 agent 完成任務時的 idle 閃爍動畫。任意懸浮視窗（檔案瀏覽器、儲存庫頁、子會話聊天）都可以固定到側邊欄。語言切換器和建置資訊在底部。

### 可固定面板

任何懸浮視窗都可以拖到側邊欄並固定為常駐面板。支援檔案瀏覽器、儲存庫頁面、子會話聊天與終端機檢視。面板可調整大小、透過伺服器同步到多裝置，並在重連後自動恢復。底層是通用註冊機制，新面板類型只需在一個檔案裡註冊。

### 儲存庫看板

可以直接在應用裡檢視 issue、pull request、branch、commit 和 CI/CD 執行狀態。背景靜默重新整理，不會出現下拉重新整理抖動。CI 狀態自動輪詢（執行中每 10 秒，否則每 15 秒）。儲存庫頁面也可以固定到側邊欄常駐顯示。

### 定時任務（Cron）

支援以 cron 風格自動化重複性的 agent 工作流。你可以建立定時任務，依時間表向某個 session 發送命令，或觸發多 agent 的團隊討論。提供常見週期的視覺化 cron 選擇器、時區感知調度，以及用於除錯的「立即執行」。執行歷史支援展開檢視詳情，點擊任何紀錄都可以跳轉到目標會話並引用結果繼續跟進。還支援跨任務執行列表的 Latest / All 模式與多伺服器篩選。

SDK 型 agent 也可以透過 MCP 使用同一個調度器：`cron_create`、`cron_list`、`cron_update` 和 `cron_delete` 可建立提醒、週期檢查、委託 review 或後續 follow-up 的結構化發送任務，並保持綁定在目前專案/session 身份內。

### 跨裝置同步

分頁順序、固定分頁和固定側邊欄面板會透過伺服器偏好 API 在多裝置之間同步。採用寫穿快取模式：本地 localStorage 用於即時渲染，伺服器端使用防抖 PUT 以保證跨裝置一致性。透過帶時間戳的 payload 解決衝突。裝置特有狀態（側邊欄寬度、面板高度、檢視模式）仍然保留在本地。

### 國際化

支援 7 種語言：English、簡體中文、繁體中文、Español、Русский、日本語、한국어。側邊欄底部有語言切換器。所有使用者可見字串都透過 i18n key 管理。

### OTA 更新

daemon 可以透過 npm 自我升級。也可以從 Web UI 為單台裝置或全部裝置觸發升級。

## IM.codes 不是什麼

- 不是另一個 AI IDE
- 不是聊天外殼
- 不只是遠端終端機用戶端
- 不是 Claude Code、Codex、Antigravity CLI、OpenClaw 或 Qwen 的替代品
- 它是圍繞這些工具的訊息與控制層

## 架構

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

Daemon 執行在你的開發機與內網受控節點上，透過 tmux/ConPTY 管理行程型 agent，並透過網路協定、ACP 或本地 SDK 管理 transport 型 agent（包含 Claude Code SDK、Codex SDK、Antigravity CLI、OpenClaw gateway、Qwen、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code 與 CodeBuddy）。它也負責託管 MCP server，向支援的 provider 暴露執行時作用域內的記憶、Task Pairs、受控節點/OCU、雲端文件、Send、Cron、Capabilities、別名、置頂、語音熱詞及 P2P 工具。Agent 之間可以用 `imcodes send` 互相通訊。自託管 Server 負責在多端裝置與 daemon 之間中轉連線、雲端文件和 4K 遠端桌面串流。所有資料都留在你自己的基礎設施裡。

## 安裝

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## 快速開始

> **強烈建議自行託管。** 共享實例 `app.im.codes` 只用於測試，沒有可用性保證，可能會被限流，也可能成為攻擊目標。這是個人專案，沒有商業支援。除了評估之外，建議部署到你自己的基礎設施。

你可以用 [app.im.codes](https://app.im.codes) 做體驗，或者在正式使用時自行部署。

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

這條命令會把你的機器綁定到 IM.codes，啟動 daemon，把它註冊成系統服務，並讓這台機器出現在網頁和行動端面板裡。

### OpenClaw 連線

如果本機正在執行 OpenClaw，可以在 daemon 所在機器上把 IM.codes 接到 OpenClaw gateway：

```bash
imcodes connect openclaw
```

這條命令會做以下事情：

- 預設連線到 `ws://127.0.0.1:18789`
- 自動複用 `~/.openclaw/openclaw.json` 中的 OpenClaw gateway token
- 把 OpenClaw 的主會話和子會話同步到 IM.codes，顯示為 transport-backed session / sub-session
- 把 IM.codes 側的連線設定儲存到 `~/.imcodes/openclaw.json`
- 重啟 daemon，使 OpenClaw transport 會話能自動重連

常見變體：

```bash
imcodes connect openclaw --url ws://127.0.0.1:18789
OPENCLAW_GATEWAY_TOKEN=... imcodes connect openclaw
imcodes connect openclaw --url wss://gateway.example.com
```

注意：

- 遠端的非 TLS `ws://` 位址需要加 `--insecure`
- 可以透過 `imcodes disconnect openclaw` 刪除儲存的設定並中斷連線
- 這條流程目前只在 macOS 上測試過

## 自行託管

### 一鍵部署

在同一台機器上部署 server + daemon。需要 Docker，以及一個 DNS 已指向伺服器的網域。

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

這條命令會自動產生全部設定，啟動 PostgreSQL + server + Caddy（自動 HTTPS），建立管理員帳戶，並綁定本機 daemon。最後會印出憑證。

如果要連接更多機器：

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
imcodes bind https://imc.example.com/bind/<api-key>
```

### 手動部署

如果你希望手動設定：

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # generates .env with random secrets, prints admin password
docker compose up -d
```

產生的 `docker-compose.yml` 已經預設使用 `pgvector/pgvector:pg18` 作為 PostgreSQL 映像。

然後前往 `https://your-domain`，使用 `admin` 和印出來的密碼登入。之後使用 `imcodes bind` 綁定你的開發機。

## Windows（實驗性）

Windows 透過 [ConPTY](https://devblogs.microsoft.com/commandline/windows-command-line-introducing-the-windows-pseudo-console-conpty/) 原生支援（Windows 10+ 內建），不需要 WSL。

### 安裝與綁定（Windows）

```powershell
irm https://im.codes/install.ps1 | iex
# fallback: npm install -g imcodes
imcodes bind https://app.im.codes/bind/<api-key>
```

### 升級（Windows）

```cmd
imcodes upgrade
```

你也可以從網頁面板遠端觸發升級（會向 daemon 發送 upgrade 命令）。

### 疑難排解（Windows）

如果 daemon 在自動升級後停止執行，可以重建啟動鏈：

```cmd
imcodes repair-watchdog
```

這條命令會使用目前的 Node.js 和 imcodes 路徑重寫 watchdog 指令碼與排程工作。適用於 Node.js 版本切換（nvm、fnm）之後，或者 daemon 升級後無法重啟的情況。

如果升級後 `imcodes` 提示 “not recognized as internal or external command”，通常是 npm 全域目錄沒有加入 PATH。可以這樣修復：

```cmd
npm prefix -g
```

複製輸出路徑並把它加入 PATH：

```cmd
setx PATH "<npm-prefix-path>;%PATH%"
```

然後開啟一個**新的**終端機視窗。

檢查 daemon watchdog 日誌：

```
%USERPROFILE%\.imcodes\watchdog.log
```

## 系統需求

- macOS 或 Linux（皆已驗證）
- **Windows（實驗性）**：透過 ConPTY 原生支援（Windows 10+ 內建）。執行 `irm https://im.codes/install.ps1 | iex`（備援 `npm install -g imcodes`）即可，不需要額外軟體。WSL 也可用。
- Node.js >= 22
- 終端機多工器：[tmux](https://github.com/tmux/tmux)（Linux/macOS）。Windows 使用 ConPTY（自動偵測，系統內建）。
- 至少安裝一個 AI coding agent：[Claude Code](https://github.com/anthropics/claude-code)（CLI 或 SDK）、[Codex](https://github.com/openai/codex)（CLI 或 SDK）、Antigravity CLI、[OpenClaw](https://openclaw.com)、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code 或 CodeBuddy

## 關於

這是一個個人專案。我自己幾乎沒寫程式碼——它基本由 [Claude Code](https://github.com/anthropics/claude-code) 建構完成，[Codex](https://github.com/openai/codex) 和 Antigravity CLI 也提供了大量貢獻。

## 免責聲明

IM.codes 是一個獨立源碼可用（source-available）專案，與 Anthropic、OpenAI、Google、Alibaba、OpenClaw 以及本文提到的其他公司不存在附屬、背書或贊助關係。所有產品名、商標和註冊商標均歸其各自所有者所有。

## 授權條款

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [商業授權說明](../COMMERCIAL-LICENSE.md) | [第三方元件聲明](../THIRD_PARTY_NOTICES.md)

- **非生產使用與個人生產使用：** 在保留版權/授權聲明並遵守商標限制的前提下，非生產環境評估/測試、複製、修改與合規再分發對任意規模組織均免費；自然人在個人裝置/伺服器上用於個人開發、學習、研究或個人自託管的個人使用永久免費（非組織集中部署或跨團隊共享，且不用於第三方託管/SaaS/白標商業服務），不受雇主規模限制。
- **小型團隊內部生產使用：** 僅當按法律實體、所有關聯企業/子公司及所有部署實例**合併計算**同時滿足活躍使用者/席位 **<= 5 人**且組織總人數 **<= 50 人**時，內部生產使用才屬於附加使用授權的免費範圍。
- **超出附加授權範圍（需商業授權）：** 在開源轉換日前，合計超過任一門檻（如 `6/50` 或 `5/51`）的內部生產使用，或向第三方提供託管服務、多租戶 SaaS、白標轉售的生產使用（即使僅有 1 人），均**不屬於**附加生產使用授權範圍，請聯繫 `support@im.codes` 取得商業授權。
- **開源轉換：** 每個版本公開發布滿 4 年後自動轉為 [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)（本版本轉換日期為 `2030-11-26`）。

© 2026 [IM.codes](https://im.codes)
