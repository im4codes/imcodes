# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

📖 **[完整線上使用手冊 →](https://im.codes/guide/zh-TW.html)**

**管理多專案、多任務、多裝置、多AI，就應該像喝水一樣簡單！**

> 你的個人 AI 軍團——一個工作台，所有模型與機器盡在掌握。<br>
> 別再只跟一個 AI 聊天了。指揮一支 AI 軍團。<br>
> — IM.codes

IM.codes 是一座**自託管、源碼公開、個人完全免費**、零廠商綁定的 **AI Agent IM** 工作台——而且整個產品就是用它自己 **100% 自舉**開發和營運出來的。

**寫程式只是其中一條工作流。** 同一套 **AI 軍團 + 全域任務模式 + 跨機協作 + 遠端控制 + 雲端文件** 閉環，也直接支撐著**多伺服器維運、Office 雲端文件（`DOCX` / `XLSX` / `PPTX`）、定時排程任務以及 `Remote Computer Use（RCU 遠端 AI 控機）`**。**中立自託管、零廠商鎖定：** 記憶、規範、文件與工具全部留在你自己手裡——任意 AI 廠商一鍵切換就像**換加油站一樣容易**，封號或換更強模型零損失接續。任意一台閒置小電腦或廉價雲主機都能做成 **24×7 AI 機器人**——只要在地球上有網路，給其他裝置裝上**受控節點**即可透過 **Remote Computer Use (RCU)** 隨時遠端控制。透過**原生 SDK 與 ACP 協定直連**，開箱即用支援 18+ 主流 AI 引擎自由混用與切換（[Claude Code](https://github.com/anthropics/claude-code)、[Codex](https://github.com/openai/codex)、Antigravity CLI、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy 等）。

> **說明：** 本文件是繁體中文翻譯版。**英文 README（`../README.md`）是規範版本。** 若內容有出入，以英文版為準。

> **免責聲明：** 這是一個持續快速迭代的個人源碼公開專案。不提供任何擔保、SLA，也不保證穩定性、安全性或向後相容性。請自行承擔使用風險。

## 實機展示

### 1. 全域任務模式：多任務即時看板與跨廠商自動閉環

<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/01-global-task-mode-auto-loop.gif"><img src="../landing/media/01-global-task-mode-auto-loop.gif" alt="全域任務模式：多任務即時看板與 Executor × Auditor 自動閉環" width="100%" /></a>

### 2. 多伺服器 7 天額度自動均衡與跨機派活

<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/02-multi-server-7d-quota-balance.gif"><img src="../landing/media/02-multi-server-7d-quota-balance.gif" alt="多伺服器 7 天額度自動均衡與跨機派活" width="100%" /></a>

### 3. 手機優先遙控：4K 遠端桌面與 Remote Computer Use (RCU)

<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/03-phone-first-4k-rd-ocu.gif"><img src="../landing/media/03-phone-first-4k-rd-ocu.gif" alt="手機優先遙控、4K 遠端桌面與高速桌面操作" width="100%" /></a>

## 為什麼選擇 IM.codes：解決 7 個每天都會遇到的工程痛點

每天同時維護多個儲存庫、伺服器與 AI Agent 時，一般聊天套殼和 SSH 終端很快就會失控。以下 7 個高頻工程痛點，IM.codes 在同一座工作台一次解決：

### 1. 並行 5–10 個專案，變成 30 個混亂的終端與聊天視窗
**解法：** **全域任務模式（Global Task Mode）**把所有進行中、受阻與已完成的任務聚合成單一即時進度看板（不再靠未讀數或猜測誰卡住）。搭配**跨伺服器聚合工作台**，無論連著多少台伺服器都能在同一檢視免切換直達與派工；類 Discord 多伺服器 IM 側欄與一等公民執行緒化子會話、可拖曳分頁、原生 **Split View 分割畫面**（同螢幕並排指揮 Executor 與 Auditor），以及跨端同步的**可固定側欄面板**（檔案瀏覽器、Git Diff、Issues/PR/CI 專案看板、子會話視窗），讓所有專案井然有序。

### 2. 記憶孤島、壓縮失憶，以及拋棄式失憶子 Agent
**解法：** 不同於一次性、用完即忘的拋棄式內建子 Agent，IM.codes 由 **主視窗（Main Window）** 派發可持久化、共用記憶、支援完整對話歷史與雙向互動的一等公民 **子視窗（Sub-Window）**。系統只將最終 `assistant.text` 提煉為結構化 **問題 → 解決方案** 記憶（拒絕噪音日誌），搭配本地多語言向量與伺服器端 `pgvector` 自動召回，並以可見記憶卡片（召回原因、相關度、召回次數、最近使用時間）自動同步至**跨視窗、跨專案、跨伺服器與跨模型供應商**——可選個人雲端同步與工作區級共享上下文。**四級系統級規範身份提示詞**（使用者 / 專案 / 會話 / 任務對，不壓縮、不可忽略），推薦「一個主對話專注一個專案」。支援 **`/handoff`** 秒清上下文無縫交接（比壓縮更快）、**BYOK 一鍵匯入**、對話式安裝 MCP 與 `npx skills add`。Agent 還能直接讀取**跨機聊天紀錄**（支援同專案或跨專案）實現秒級同步與無縫交接，搭配訊息釘選鎖定關鍵決策。

### 3. 伺服器、Agent 彼此孤立，7 天額度分配不均
**解法：** 原生跨服 Agent 通訊（**本機視窗用 `imcodes send` CLI**，支援 `--callback` / `--callback-meta` / `--callback-doc` 異步回傳外部系統，`--reply` 僅供內部受管會話；**跨伺服器派活統一走 `collab_send`**）內建熔斷保護，讓不同機器上的 Agent 直接互派評審、建置與修復任務。**7 天額度自動均衡**與可設定的**執行池故障切換**會在觸發限額時自動把任務分流至 18+ 原生 SDK 接入中的其他帳號與模型——任意廠商一鍵切換像換加油站一樣容易，徹底告別單一廠商鎖定，並讓任意小電腦/雲主機持續跑通 **Remote Computer Use (RCU)** 遠端控機；**即使只有一台機器**，也可以開多個系統使用者登入不同帳號，當作多個獨立伺服器節點自動平衡額度。透過 **Script 會話**與內建時區感知 **Cron** 排程任務（`cron_create` / `cron_list` / `cron_update` / `cron_delete` 及 `cron_*_self`），AI 可自主建立/關閉巡檢任務並掛上監督心跳防卡殼，派完任務即可安心休息。

### 4. AI 自己批改自己作業，以及多任務在共享測試機上互相踩踏
**解法：** 推薦省心組合：**Antigravity / Claude 擔任 Brain 主控規劃與決策，Codex 擔任獨立 Auditor 負責挑刺與驗收**——若某位審查者過度保守卡住流程，隨時可臨時切換或替換成其他模型頂上。旗艦 Brain 將目標拆解為有相依關係的簡報與編號 `[ ][ ]` 清單（`pair_create`、`pair_task_update`），在隔離的 **git worktree** 中派發跨廠商 **`Executor × Auditor`** 配對循環，依結構化 `PASS` / `REWORK` 裁決（`pair_verdict`）收斂至測試與 CI 全綠。**共享資源鎖**（`pair_resource_claim`）徹底避免多任務搶佔同一台測試機、GPU 或目錄。中小型任務用 **Pair**，長週期大工程支援 **OpenSpec** 規格驅動，難題可啟動多模型 **Team** 圓桌討論（`audit` / `review` / `discuss` / `brainstorm`，`@@all(config)`），並支援輪次級**監督執行**（`off` / `supervised` / `supervised_audit`）。

### 5. 跨機甚至跨太平洋同時控制 AI 與電腦
**解法：** **手機擁有桌面端全部完整功能，就是日常工作的核心，完全可以脫離電腦**——原生 iOS/Android App（生物辨識登入、支援自訂熱詞的串流語音）採手機優先 **3 步優先順序**：**① 一眼看清任務狀態 → ② 即時語音或文字派工 → ③ 一鍵審批拍板與遠端接管**（支援 **iOS 鎖定畫面下拉一鍵「批准推薦」**），與桌面、Web、iPad、**iPhone Duo / 摺疊螢幕**雙螢幕跨展全端即時同步，連 **Apple Watch** 也能查看狀態、收推播提醒並抬手語音派活。內網 Linux、Windows、macOS 機器透過輕量級 Rust 邊緣端（`imcodes-edge`）註冊為**受控節點**——無需公網 IP、VPN 或連接埠轉發。在任意對話輸入 `^` / `^^(nodeId)` 即可執行受限 `exec_remote`、直連/中繼檔案傳輸、**[Remote Computer Use（RCU 遠端 AI 控機）](https://github.com/im4codes/remote-computer-use)** `computer_use_call`——已升級支援**原生系統 UI 樹讀取與多步批次動作**一次下發執行（遠快於傳統單步截圖點擊；基於 Leo 的 [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use) MIT 演進）以及迴環 CDP 瀏覽器自動化。瀏覽器或手機端直接開啟內建免費 **4K 遠端桌面（`AIDesk` / `AIDesk.to`）**，支援觸控手勢、虛擬滑鼠與**最多 16 台**多機桌面牆（截圖展示 4 宮格）。`NAT1–NAT3` 優先直連 P2P，`NAT4` 自動回退中繼。

### 6. 離開電腦後沒法看程式碼、Git Diff 和 `localhost` 即時預覽
**解法：** 手機與 Web 端內建完整**檔案瀏覽器與 Git 變更**，支援目錄樹、上傳/下載、聊天內本地圖片縮圖與全螢幕燈箱、彩色 `+新增`/`-刪除` Git Diff、語法高亮預覽、HTML 安全渲染預覽及 5 秒自動更新。透過 **WebSocket 通道 `localhost` 即時預覽**（支援 HMR 熱重載）在任意裝置直接預覽本地開發伺服器——無需公網網域或第三方穿透工具。內建 **TCP 連接埠轉發**（`port_forward_*`）與**一鍵全群 OTA 守護行程升級**。

### 7. 記不住伺服器 IP、維運手冊散落各處、團隊協作不敢放權
**解法：** 儲存私有**主機別名**並在輸入框透過 `;` / `;;(name)` 引用——跨裝置同步並在頻外解析，再也不用死記一堆 IP。內建 **雲端文件 + ONLYOFFICE / Collabora Online（WOPI）雙引擎 + DocBuilder**，讓 **Office 文件（DOCX / XLSX / PPTX）、維運手冊與 AI Skills 跑在與寫程式、維運完全同一套閉環上**，輸入 `&` 即可注入對話，也可讓 Agent 透過 `cloud_docs` MCP 協作建立、轉換與編輯文件。支援依個人或群組對團隊開發機、受控節點、即時會話/子會話與雲端文件進行細粒度 **`viewer` / `participant`** 即時協作（操作者標籤清晰、支援一鍵撤銷），私有群組將個人與家庭裝置嚴格隔離。

## 近期重大更新（v1.2 · 2027-01）

- **微應用執行期與同步收藏夾（入口：右上角 `🌐` 本機網頁預覽 → 收藏夾）：** 所有跨裝置同步的預覽書籤（`local_preview_bookmarks_manage`）與微應用卡片皆位於介面**右上角 `🌐`（本機網頁預覽）瀏覽器按鈕 → 「收藏夾」**內。支援 Daemon 託管 `127.0.0.1:18400–18999` Node.js 應用、即時健康圓點、管理抽屜（概覽／日誌／AI Schema／啟停重啟／匯出備份上限 4 MB／解除安裝）、一鍵**部署到常駐伺服器**（保留資料 + 自動回滾，受控節點除外）、`imcodes apps` CLI 與 `mini_apps_manage` MCP 工具。 **預設內建 AI 接入（無需額外要求）：** 每個由 AI 建立的微應用預設自動暴露本機回環 HTTP/JSON 介面與 `GET /api/schema` 給 IM.codes 自己的 AI（直接在聊天讀寫操控），嚴禁在微應用 UI 內自建重複的嵌入式 AI 對話框或直連 LLM API 用戶端。已安裝微應用會**自動納入模型索引**——例如建好「**AI 記帳**」後，之後任意新對話傳一句 *「午餐 120 元記一筆」*，AI 即自動讀取 `/api/schema` 並透過本機 HTTP 介面記帳。
- **一人集團（OPC 2.0）與參謀團：** 頂層**董事長辦公室**、30 秒建集團精靈、6 套產業藍圖、部門目錄與負責人直達派單（`org_units_manage`）、**參謀團**（`advisory_council_manage`，`general_3` / `lightweight_1` 範本與盲投）以及工作流視覺驗收門檻。
- **記憶中心（4 分頁）、三層重要記憶與知識掛載：** 統一 `memory_manage`（合併預算 25,000 Tokens／常駐下限 4,000 Tokens）、非同步四合一壓縮治理、**15 版身分歷史差異預覽與一鍵還原**，以及**雲端文件三層知識掛載**（L0/L1 零 LLM 大綱 + L2 作用域混合 RAG）。
- **個人手機超級助理與即時音視訊控機（Live Control）：** 多源收件匣（Android 唯讀增量簡訊／通知 + OTP 護盾、iOS 捷徑 AppIntents 轉發與附件）、反向動作引擎（**iOS < 26** 自動回退提醒／行事曆）與即時音視訊 **Live Control**（barge-in、相機／螢幕分享、WebRTC P2P DataChannel、PC 本機擷取）。

## 傳統做法 vs IM.codes

| 維度 | 傳統做法（聊天套殼 / SSH / 單一 Agent） | IM.codes |
| --- | --- | --- |
| **任務與會話編排** | 30 個散落終端與聊天視窗，靠手動翻找誰跑完、誰卡住 | **全域任務模式**即時看板；**主視窗 → 一等公民子視窗**（非拋棄式失憶子 Agent） |
| **記憶與規則持久性** | 對話壓縮就失憶，換視窗/換模型得重頭貼規則 | 跨機/跨專案/跨廠商 **問題 → 解決方案** 記憶 + **四層抗壓縮持久身份** |
| **多機通訊與額度利用** | 機器與帳號各自孤立，一台限額另一台空轉 | **本機 `imcodes send` CLI + 跨機 `collab_send`**、**7 天額度自動均衡**、單機多系統使用者拆帳 |
| **品質把關與並行隔離** | AI 自己批改自己作業，多任務在共享測試機互踩 | 隔離 worktree **`Executor × Auditor`** 循環（推薦 Antigravity/Claude Brain + Codex 審計，可隨時替換）+ 共享資源鎖 |
| **行動端與遠端控制** | 離電腦就失明，得靠額外遠桌與公網穿透 | 手機優先 3 步閉環 + **Apple Watch**、受控節點、免費 **4K 遠端桌面**、**Remote Computer Use (RCU)** 與 `localhost` 預覽 |
| **文件與非寫程式工作流** | 寫程式、維運與 Office 文件割裂在 5 套工具裡 | **雲端文件（DOCX / XLSX / PPTX）**、Cron、維運告警與寫程式共用同一套 AI 軍團閉環 |

## 介面截圖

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

### iPhone Duo / 摺疊螢幕

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo1.png"><img src="../landing/imcodes-duo1.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo2.png"><img src="../landing/imcodes-duo2.png" width="48%" /></a>
</p>

### 手機端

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

手錶端支援快速查看會話狀態、未讀數、推播通知以及抬手語音快捷回覆。

## 下載

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS、iPadOS 與 Apple Watch：** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424)（會話列表、未讀數、推播通知與腕上快捷回覆）
- **Web 版：** [app.im.codes](https://app.im.codes)
- **Android（最新 · R2 CDN）：** [APK（Google Play 版）](https://im.codes/api/downloads/latest/android-with-fcm) · [APK（無 Google 版）](https://im.codes/api/downloads/latest/android-without-fcm)
- **桌面端安裝檔（最新 · R2 CDN）：** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **歷史版本：** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## 安裝

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## 快速開始

> 你可以直接使用 `app.im.codes`，也可以隨時自行託管部署到自己的伺服器上。

1. **日常桌面電腦（macOS / Windows / Linux）：** 直接下載安裝 **桌面 App** 並登入，自動完成本機工作節點綁定，無需手敲指令。
2. **純無頭 Linux / 遠端伺服器：** 安裝 CLI 後執行：

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

該命令會綁定機器、啟動守護行程、註冊系統服務，並將機器接入 Web/行動端工作台。完整教學見[線上使用手冊](https://im.codes/guide/zh-TW.html)。

## 自託管部署

### 一鍵部署

在單台機器上同時部署伺服器端與守護行程，需要 Docker 以及已解析到該伺服器的網域。

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

該命令會一步完成設定產生、啟動 PostgreSQL + 伺服器端 + Caddy 自動 HTTPS、建立管理員帳號並綁定本機守護行程，結束後會列印登入憑證。

接入更多開發機：

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
imcodes bind https://imc.example.com/bind/<api-key>
```

### 手動部署

如果需要手動設定：

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # 產生帶隨機金鑰的 .env，並列印管理員密碼
docker compose up -d
```

產生的 `docker-compose.yml` 已預設使用 `pgvector/pgvector:pg18` 作為 PostgreSQL 映像檔。

開啟 `https://your-domain`，使用 `admin` 和列印的密碼登入，再透過 `imcodes bind` 綁定你的開發機。

## Windows

Windows 提供原生支援，無需 WSL。透過原生 SDK 與 ACP 協定直連 18+ 主流 AI 引擎，即開即用。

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

也可以在 Web 工作台中發起遠端升級。

### 故障排查（Windows）

如果自動升級後守護行程停止，請重建啟動鏈：

```cmd
imcodes repair-watchdog
```

該命令會依目前 Node.js 與 imcodes 路徑重寫 watchdog 腳本與排程工作。切換 Node.js 版本（nvm、fnm）或升級後無法自啟時需要執行。

如果升級後提示 `imcodes` 不是內部或外部命令，可能是 npm 全域目錄不在 PATH 中。查看路徑：

```cmd
npm prefix -g
```

複製輸出路徑並加入 PATH：

```cmd
setx PATH "<npm-prefix-path>;%PATH%"
```

然後開啟一個**新的**終端視窗。

查看守護行程 watchdog 錯誤日誌：

```
%USERPROFILE%\.imcodes\watchdog.log
```

## 架構與自動化參考

```
你（瀏覽器 / 桌面端 / 手機端 / Apple Watch）
        ↓ WebSocket
Server（自託管 + pgvector + 雲端文件）
        ↓ WebSocket
Daemon（開發機）  |  imcodes-edge（內網受控節點 / 可選 AIKVMbox）
        ↓ 原生 SDK / ACP 協定 / 託管 MCP
AI Agent（Claude Code / Codex / Antigravity CLI / Qwen / Cursor / Copilot / OpenCode 等）
        ↔ imcodes send / collab_send（Agent 間與跨服通訊）
```

- **守護行程與邊緣端：** 開發機執行輕量 Node.js 守護行程，透過**原生 SDK 與 ACP 協定**直連 Claude Code SDK、Codex SDK、Antigravity CLI `agy-sdk`、Qwen、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy 等 18+ 主流 AI 引擎，即開即用。內網受控節點執行 `imcodes-edge`，提供受限遠端執行、檔案傳輸、Computer Use 與 4K 遠端桌面。一切資料都留在你的基礎設施中。
- **託管 MCP 工具面：** 向受支援的 SDK/ACP 供應商暴露執行期綁定作用域的 stdio MCP，Agent 無法偽造會話、專案、使用者或伺服器身份。涵蓋 **記憶**（`search_memory`、`list_memory_summaries`、`get_memory_sources`、`save_observation`、`save_preference`）、**Task Pairs 與執行池**（`pair_create`、`pair_dispatch`、`pair_verdict`、`pair_close`、`pair_task_update`、`pair_resource_claim`、`execution_pool_get` / `execution_pool_set`）、**受控節點與 Computer Use**（`list_machines`、`exec_remote`、`send_file_to_machine`、`fetch_file_from_machine`、`computer_use_docs`、`computer_use_call`）、**雲端文件**（`cloud_docs`）、**通訊**（`send_list_targets`、`send_im_message` / `collab_send`）、**排程任務**（`cron_create`、`cron_list`、`cron_update`、`cron_delete`、`cron_*_self`）、**別名與釘選**（`resolve_alias`、`save_alias`、釘選、語音熱詞）、**能力管理**（`capability_*`）以及 **P2P 連接埠轉發**（`p2p_*`、`port_forward_*`、`local_preview_bookmarks_manage`、`mini_apps_manage`、`org_units_manage`、`advisory_council_manage`、`memory_manage`、`mobile_action_trigger`、`mobile_calendar_manage`、`mobile_alarm_manage`）。UI 即時顯示各供應商就緒狀態與脫敏後的近期工具呼叫。
- **本機 Agent 間通訊與腳本自動化（`imcodes send`）：** 在**本機**任意 Agent 或 `script` 會話中呼叫 `imcodes send` 向本機任意視窗派發訊息，將日誌監控、Webhook 與 CI 告警直接接進 Agent（內建深度、頻率與廣播熔斷限制；**跨伺服器通訊統一使用 `collab_send`**）。輸入框快捷符號：`@` 選專案檔案、`@@` 觸發 Team 討論（`@@all(config)` / `@@all+`）、`;` 插入私有別名、`^` 選受控節點、`&` 選雲端文件。

```bash
# 內部受管會話之間互回（--reply 需位於 IMCODES_SESSION）
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"

# 外部系統接入（GitHub PR/Issue、CI 告警、機器人異步回傳）
imcodes send "Claude" "main 分支 CI 失敗，請排查 /tmp/ci.log 並修復" \
  --callback https://hooks.example.com/imcodes-result \
  --callback-meta '{"pr":42,"repo":"app"}' \
  --callback-doc @/etc/imcodes/ci-callback-api.md
```

> **提示：** `--reply` 僅用於內部受管會話；外部系統異步回傳請使用 `--callback <url>`、`--callback-meta <json>` 與 `--callback-doc <文字或@檔案>`。高頻回傳 API 文件建議放入會話身份檔以複用快取、節省 Token。

```python
# monitor.py — 在 script 會話中監聽日誌，發現錯誤自動喚醒 Agent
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

### 國際化

支援 7 種語言：English、简体中文、繁體中文、Español、Русский、日本語、한국어。側欄底部隨時切換，所有使用者可見文案均使用 i18n 鍵管理。

### IM.codes 不是什麼

- 不是又一個 AI IDE
- 不只是聊天套殼
- 不只是遠端終端客戶端
- 不是用來替代 Claude Code、Codex、Antigravity CLI 或 Qwen 的
- 它是圍繞它們的通訊、記憶、互審與控制層

## 可選硬體擴充：AIKVM（約 $15 AIKVMbox）

當目標電腦未開機、系統當機或需要進 BIOS 重灌系統，軟體 Agent 無法觸及作業系統時，可將 **AIKVMbox**（~$15 參考 DIY 硬體：二手玩客雲 Amlogic S805 + MS2109 HDMI 擷取卡）作為**可選硬體擴充**接入 `imcodes-edge`，變身 BIOS 級 AI 與人工 IP-KVM —— **Powered by IM.codes**。官網：[AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · 獨立展示倉：[im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk) · [im4codes/remote-computer-use](https://github.com/im4codes/remote-computer-use)。

- **WebRTC P2P/TURN 與最高 60Hz 擷取：** 宣告 `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1`，視訊與鍵鼠零 HTTP/WS 中繼，支援 MJPEG 自動回退與恢復。擷取卡原生最高支援 **60Hz**（`1080p`/`720p`）：P2P 直連不設人為幀率上限，TURN 中繼依 `relayBitrateCapBps` 頻寬自適應。
- **USB OTG HID、虛擬介質（MSD）與 ATX：** USB OTG HID / CH9329 鍵鼠模擬，支援本地上傳或遠端 URL 拉取掛載 ISO 實現 BIOS 級重灌系統；原生 `/dev/gpiochipN` ATX 開關機控制並自動相容 One-KVM SQLite 設定；支援 **7 級硬體序號自動命名**以區分多台 `AIKVMbox`。
- **免驅 AI 橋接與跨系統鍵位對應：** `crates/imcodes-aikvm-bridge/` 走 Windows CDC-ACM 序列埠，暴露 UI 樹讀取與繞過輸入法的 `OP_TYPE_TEXT`（自動回退 USB HID），支援目標系統自動識別與依機記憶 `macOS ↔ Windows/macOS/Linux` 鍵位對應。在支援 USB 序列埠橋接的 Windows 目標機上，單段文字貼上會自動寫入目標剪貼簿並發送 `Ctrl+V`（多段文字或舊版省略該欄位的請求不走剪貼簿）；不支援時自動回退序列埠文字輸入或**純 HID Unicode／中文輸入**。
- **維運與控制台體驗：** 終端自動跳過首次開機改密精靈直達 root shell，固定單行狀態列完整保留畫面高度，相容 One-KVM v2、PiKVM `kvmd`、NanoKVM、JetKVM 等多後端，提供 `scripts/aikvm-lan-provision.mjs` 區域網路一鍵配網腳本。

### 核心規格一覽（`AIKVMbox`）

| 規格項 | 亮點 |
|---|---|
| **解析度與幀率** | **`1080p · Up to 60 FPS`** — WebRTC P2P 直連不限幀，中繼依頻寬自適應 |
| **視訊串流** | **`Hardware H.264`** — 低延遲硬體編碼，支援 MJPEG 自動回退與恢復 |
| **參考硬體** | **`~$15 AIKVMbox`** — BIOS 級控制、虛擬 ISO 介質、ATX 電源與 USB HID |
| **二進位體積** | **`7.5 MB`** — 單一靜態可執行檔，零系統依賴，隨插即用 |

*說明：擷取卡原生最高支援 **60Hz**（`1080p`/`720p`）；實際幀率因硬體平台（ARMv7 / ARM64 / x86）而異。*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="AIKVMbox 1920x1080 H.264 V4L2 M2M 控制畫面" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="虛擬介質 MSD ISO 掛載介面" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="AIKVM 拓撲圖" /></a>
</p>

### 參考硬體清單 BOM（約 $15，二手參考價）

| 部件 | 規格 / 作用 | 預估成本 |
|---|---|---|
| OneCloud（玩客雲） | Amlogic S805 · 1GB 記憶體 · 8GB eMMC · GbE | ~$4–8（¥20–50） |
| MS2109 HDMI→USB | 1080p HDMI 視訊擷取棒 | ~$5–6（¥30–40） |
| 線材與 ATX（可選） | USB-A 雙公頭 OTG、HDMI、網路線、可選 GPIO ATX | ~$3–5 |

### 開源 KVM 參考專案與合規聲明

| 專案 | Stars | 授權 | 角色說明 |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | 玩客雲 IP-KVM 生態標竿（`docs.one-kvm.cn`） |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | 樹莓派 IP-KVM 生態（`kvmd`，`pikvm.org`） |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | 低成本 RISC-V SG2002 IP-KVM（`wiki.sipeed.com/nanokvm`） |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | Go + WebRTC H.264 IP-KVM（`jetkvm.com`） |

> **授權合規聲明：** IM.codes 採用 **BSL 1.1** 授權。上述專案僅用於生態致敬、方案對比與協定互操作說明，**未將任何 GPL/AGPL 原始碼複製進入 IM.codes**。

## 環境需求

- macOS、Linux 或 Windows（無需 WSL；執行 `irm https://im.codes/install.ps1 | iex`，備選 `npm install -g imcodes`）
- Node.js >= 22
- **原生 SDK 與 ACP 協定直連**，跨 18+ 主流 AI 引擎即開即用。
- 至少安裝一個 AI Agent：[Claude Code](https://github.com/anthropics/claude-code)、[Codex](https://github.com/openai/codex)、Antigravity CLI、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code 或 CodeBuddy

## 關於

這是一個個人專案。一開始是用 [Claude Code](https://github.com/anthropics/claude-code) 起步的；現在完全靠 Antigravity 和 [Codex](https://github.com/openai/codex) 持續開發和交付。再見了 Claude，永遠不見。

## 免責聲明

IM.codes 是一個獨立源碼可用（source-available）專案，與 Anthropic、OpenAI、Google、Alibaba 以及本文提到的其他公司不存在附屬、背書或贊助關係。所有產品名、商標和註冊商標均歸其各自所有者所有。

## 授權條款

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [商業授權說明](../COMMERCIAL-LICENSE.md) | [第三方元件聲明](../THIRD_PARTY_NOTICES.md)

- **非生產使用與個人生產使用：** 在保留版權/授權聲明並遵守商標限制的前提下，非生產環境評估/測試/開發、複製、修改與合規再分發對任意規模組織均免費；自然人在個人裝置/伺服器上用於個人開發、學習、研究或個人自託管的個人使用永久免費（非組織集中部署或跨團隊共享，且不用於第三方託管/SaaS/白標商業服務），不受雇主規模限制。
- **小型團隊內部生產使用：** 僅當按法律實體、所有關聯企業/子公司及所有部署實例**合併計算**同時滿足活躍使用者/席位 **<= 5 人**且組織總人數 **<= 50 人**時，內部生產使用才屬於附加使用授權的免費範圍。
- **超出附加授權範圍（需商業授權）：** 在開源轉換日前，合計超過任一門檻（如 `6/50` 或 `5/51`）的內部生產使用，或向第三方提供託管服務、多租戶 SaaS、白標轉售的生產使用（即使僅有 1 人），均**不屬於**附加生產使用授權範圍，請聯繫 `support@im.codes` 取得商業授權。
- **開源轉換：** 每個版本公開發布滿 4 年後自動轉為 [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)（本版本轉換日期為 `2030-11-26`）。
- **歷史版本：** 在採用 Business Source License 1.1 之前發布的 IM.codes 版本，就那些特定的歷史提交而言仍適用 MIT 授權。

© 2026 [IM.codes](https://im.codes)
