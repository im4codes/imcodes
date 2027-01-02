# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

📖 **[完全オンラインユーザーガイド →](https://im.codes/guide/ja.html)**

**いくつものプロジェクト、タスク、デバイス、複数の AI を操ることは、呼吸するほど自然で簡単であるべきです。**

> あなただけの AI 部隊——ひとつのワークベンチで、あらゆるモデルとマシンを意のままに。<br>
> 1つの AI とチャットするのをやめよう。AI 部隊を指揮しよう。<br>
> — IM.codes

IM.codes は、**セルフホスト・ソース公開・個人利用は完全無料**、ベンダーロックインなしの **AI Agent IM** ワークベンチです。しかもこのプロダクト自体が、IM.codes 自身によって **100% セルフブートストラップ**で開発・運用されています。

**コーディングは数あるワークフローのひとつにすぎません。** 同じ **AI 部隊・グローバルタスクモード・クロスサーバー連携・リモート制御・Cloud Docs** のループ上で、**サーバー運用、Office クラウド文書（`DOCX` / `XLSX` / `PPTX`）、定期 Cron ジョブ、`Remote Computer Use (RCU)`** までそのまま動きます。**中立・ベンダーロックインゼロ：** メモリ・ルール・文書・ツールは自分のインフラに残り、AI プロバイダーは**ガソリンスタンドを変えるようにワンクリックで切替可能**。使っていないミニ PC や安価な VPS が **24×7 AI ロボット**になり、地球上のどこにあっても対象端末に**管理ノード**を入れれば **Remote Computer Use (RCU)** で遠隔操作できます。**ネイティブ SDK / ACP プロトコル直結**で 18 以上の主要 AI エンジン（[Claude Code](https://github.com/anthropics/claude-code)、[Codex](https://github.com/openai/codex)、Antigravity CLI、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy など）を自由に切り替えられます。

> **注記:** 本ファイルは日本語翻訳版です。**英語 README（`../README.md`）が正本です。** 差異がある場合は英語版が優先されます。

> **免責事項:** 本プロジェクトは活発に開発中の個人向けソース公開プロジェクトです。保証、SLA、安定性・セキュリティ・後方互換性の保証はありません。自己責任でご利用ください。

## 実際の動作を見る

### 1. グローバルタスクモード：ライブ進捗ボードとクロスベンダー自動ループ

<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/01-global-task-mode-auto-loop.gif"><img src="../landing/media/01-global-task-mode-auto-loop.gif" alt="グローバルタスクモード：ライブ進捗ボードと Executor × Auditor 自動ループ" width="100%" /></a>

### 2. マルチサーバー 7 日間クォータ自動分散とクロス機ディスパッチ

<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/02-multi-server-7d-quota-balance.gif"><img src="../landing/media/02-multi-server-7d-quota-balance.gif" alt="マルチサーバー 7 日間クォータ自動分散とクロス機ディスパッチ" width="100%" /></a>

### 3. スマホ優先の遠隔操縦：4K リモートデスクトップと Remote Computer Use (RCU)

<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/03-phone-first-4k-rd-ocu.gif"><img src="../landing/media/03-phone-first-4k-rd-ocu.gif" alt="スマホ優先の遠隔操縦、4K リモートデスクトップと高速デスクトップ操作" width="100%" /></a>

## なぜ IM.codes なのか：毎日の開発で直面する 7 つの課題と解決策

複数のリポジトリ・マシン・AI エージェントを日常的に併用すると、チャットラッパーや SSH 端末はすぐに破綻します。IM.codes は次の 7 つのリアルな開発課題をひとつのワークベンチで解消します。

### 1. 5〜10 個の並列プロジェクトが 30 個の散らかった端末とチャット窓に膨れ上がる
**解決策:** **グローバルタスクモード（Global Task Mode）**により、実行中・ブロック中・完了のすべてのタスクが 1 枚のライブ進捗ボードに集約されます（未読数や勘に頼る必要はありません）。さらに**サーバー横断アグリゲートワークベンチ**で接続サーバー数に関係なく 1 画面から即座に切替・指示でき、Discord 風マルチサーバー IM サイドバー、スレッド化されたファーストクラスのサブウィンドウ、ドラッグ可能なタブ、ネイティブ **Split View**（Executor と Auditor を横並びでリアルタイム操縦）、デバイス間同期の**ピン留め可能パネル**（ファイルブラウザ、Git Diff、Issues/PR/CI ダッシュボード、サブセッション）で整理を保てます。

### 2. メモリの分断、圧縮による忘却、使い捨てサブエージェント
**解決策:** 記憶を捨てて消える使い捨ての内蔵サブエージェントとは異なり、IM.codes では **メインウィンドウ（Main Window）** が記憶を共有し永続履歴と双方向対話を持つファーストクラスの **サブウィンドウ（Sub-Window）** を起動します。最終出力 `assistant.text` のみを構造化された**課題 → 解決策**メモリとして抽出し（ノイズログは除外）、ローカル多言語埋め込みとサーバー側 `pgvector` で自動想起します。想起理由・スコア・利用回数・最終利用日時を可視カードで表示し、**ウィンドウ・プロジェクト・サーバー・モデルプロバイダーを横断して自動同期**（任意のクラウド同期・ワークスペース共有コンテキスト対応）。**4 階層のシステム級アイデンティティ**（ユーザー / プロジェクト / セッション / ペア、圧縮も無視もされないルール）と「1 プロジェクト 1 メイン窓口」を推奨。圧縮より速い **`/handoff`**、**BYOK ワンクリック取込**、チャットからの MCP 導入と `npx skills add` に対応し、**クロスサーバーのチャット履歴参照**（同一プロジェクト/別プロジェクト）とメッセージのピン留めにより引き継ぎも一瞬です。

### 3. サーバーとエージェントの孤立、偏った 7 日間クォータ
**解決策:** サーキットブレーカー付きのネイティブ通信（**ローカルマシン向けは `imcodes send` CLI**、`--callback` / `--callback-meta` / `--callback-doc` で外部非同期コールバック対応、`--reply` は内部管理セッション専用。**サーバー間連携は `collab_send`**）により、エージェント同士が直接レビューや修正を依頼できます。**7 日間クォータ自動分散**と **Execution Pool フェイルオーバー**が、制限到達時に 18 以上のネイティブ SDK へ自動で振り分けます（ガソリンスタンド感覚でプロバイダーを即座に切替可能、ミニ PC や安価な VPS から **Remote Computer Use (RCU)** を 24×7 継続実行）。**1 台のマシン**でも複数の OS ユーザーで別アカウントにログインすれば、独立した複数サーバーとしてクォータを自動分散できます。**Script セッション**と自律 **Cron**（`cron_create` / `cron_list` / `cron_update` / `cron_delete`、`cron_*_self`）で監視ハートビートを自動付与し、タスクを投げたまま安心して休めます。

### 4. AI が自分の課題を自己採点し、共有テスト機で衝突する
**解決策:** おすすめの手軽な構成は、**Antigravity / Claude を Brain（司令塔）に据え、Codex を独立 Auditor（監査役）に置く組み合わせ**です。もし監査側が過度に保守的になって進行を止めた場合は、いつでも一時的に別モデルへ交代・差し替えできます。旗艦 Brain が目標を依存関係付きブリーフと番号付き `[ ][ ]` チェックリスト（`pair_create`、`pair_task_update`）に分解し、隔離された **git worktree** 上でクロスベンダーの **`Executor × Auditor`** ペアがテストと CI が通るまで `PASS` / `REWORK`（`pair_verdict`）で収束します。**共有リソースロック**（`pair_resource_claim`）が検証 VM・GPU・ディレクトリの衝突を防止。中小タスクは **Pair**、長期大規模開発は **OpenSpec** 仕様駆動、難題は複数モデルの **Team** 円卓議論（`audit` / `review` / `discuss` / `brainstorm`、`@@all(config)`）とターン単位の**監視実行**（`off` / `supervised` / `supervised_audit`）に対応。

### 5. 太平洋を挟んでも、複数マシンの AI と PC を同時に操縦したい
**解決策:** **スマホにデスクトップの全機能をそのまま搭載。PC を持ち歩かなくても完結します。**ネイティブ iOS/Android アプリはスマホ優先の **3 ステップ導線**を採用：**① 一目で状況把握 → ② 音声やテキストで即座に指示 → ③ iOS ロック画面の引き下げ「推奨を承認」＆リモート引き継ぎ**。デスクトップ、Web、iPad、**iPhone Duo / 折りたたみ**2 画面とリアルタイム同期し、**Apple Watch** でも状態確認・プッシュ通知・手首からの音声指示ができます。NAT 配下の Linux / Windows / macOS は軽量 Rust バイナリ `imcodes-edge` で**管理ノード**として登録（パブリック IP・VPN・ポート開放不要）。`^` / `^^(nodeId)` からスコープ付き `exec_remote`、ファイル転送、`computer_use_call` による **[`Remote Computer Use (RCU)`](https://github.com/im4codes/remote-computer-use)**（**OS ネイティブ UI ツリー解析＋マルチステップ一括実行**へ進化し、遅い単発スクショ操作を大幅高速化；Leo 氏の [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use)、MIT を基盤に拡張）、ループバック CDP ブラウザ自動化を実行可能。内蔵の無料 **4K リモートデスクトップ（`AIDesk` / `AIDesk.to`）** では、タッチ操作・仮想マウス・**最大 16 台**のデスクトップウォール（スクショは 4 分割）を利用でき、`NAT1–NAT3` は直接 P2P、`NAT4` はリレーへ自動フォールバックします。

### 6. 外出先からコード・Git Diff・`localhost` プレビューを確認できない
**解決策:** モバイルと Web の**ファイルブラウザ & Git 変更**はツリー表示、アップロード/ダウンロード、チャット内の画像サムネイル・ライトボックス、カラーの `+追加`/`-削除` diff、シンタックスハイライト、HTML 安全プレビュー、5 秒自動更新に対応。**WebSocket トンネル経由の `localhost` ライブプレビュー**は HMR/ホットリロードに対応し、外部トンネル不要です。**TCP ポートフォワーディング**（`port_forward_*`）と**ワンクリック一括 OTA 更新**も備えます。

### 7. サーバー IP の暗記、手順書の散在、安全なチーム共有の難しさ
**解決策:** オーナー単位の**プライベートエイリアス**を `;` / `;;(name)` で挿入（デバイス間同期・帯域外解決）すれば、IP を暗記する必要はもうありません。内蔵 **Cloud Docs + ONLYOFFICE / Collabora Online (WOPI) + DocBuilder**（`&` ピッカー、`cloud_docs` MCP）で **Office 文書（DOCX/XLSX/PPTX）・Runbook・AI Skills をコーディングや運用とまったく同じループ上**で共同編集・変換できます。チーム開発機・管理ノード・ライブセッション・Cloud Docs は **`viewer` / `participant`** 権限とワンクリック取り消しで安全に共有でき、プライベートグループで個人/家庭用マシンを隔離します。

## 最新アップデート（v1.2 · 2027-01）

- **Mini-Apps ランタイム＆同期ブックマーク（入口：右上 `🌐` ローカルWebプレビュー → ブックマーク）：** 同期ブックマーク（`local_preview_bookmarks_manage`）と Mini-App カードは画面**右上の `🌐`（ローカルWebプレビュー）ブラウザボタン → 「ブックマーク」**内にあります。`127.0.0.1:18400–18999` の Daemon 管理 Node.js アプリ、ライブヘルスドット、管理ドロワー（概要・ログ・AI Schema・起動/停止/再起動・バックアップ出力上限 4 MB・削除）、**常時稼働サーバーへの一括配備**（データ保持＋自動ロールバック、制御ノード除外）、`imcodes apps` CLI、`mini_apps_manage` MCP を提供。 **既定で AI 連携対応（個別指定不要）：** AI が作成するすべての Mini-App はデフォルトでローカルループバック HTTP/JSON API と `GET /api/schema` を IM.codes 自身の AI に自動公開します（チャットから直接操作）。UI 内に重複する埋め込み AI チャット欄や直接 LLM API クライアントは実装しません。導入済み Mini-App は **LLM に自動インデックス**されるため、「**AI 家計簿**」を作っておけば別チャットで *「ランチ 1,200 円を記録して」* と送るだけで `/api/schema` を読みローカル HTTP API で記帳できます。
- **OPC 2.0（一人グループ）＆参謀団：** 最上位**会長室**、30 秒セットアップ、6 業界ブループリント、`org_units_manage`、**参謀団**（`advisory_council_manage`、`general_3` / `lightweight_1`、ブラインド投票）、ビジュアル受入ゲート。
- **メモリセンター（4 タブ）＆ 3 層ナレッジマウント：** `memory_manage` による 3 層重要メモリ（合計予算 25,000 Tokens／常駐下限 4,000 Tokens）、非同期 4-in-1 圧縮ガバナンス、**15 世代アイデンティティ履歴**とワンクリック復元、**クラウド文書 3 層ナレッジマウント**（LLM 不要 L0/L1＋L2 ハイブリッド RAG）。
- **個人モバイルスーパーアシスタント＆ Live Control：** Android 増分 SMS/通知＋OTP シールド、iOS ショートカット AppIntents、逆方向操作（**iOS < 26** アラーム自動フォールバック）、リアルタイム音声/映像 **Live Control**（barge-in、カメラ/画面共有、WebRTC P2P DataChannel、PC ローカル画面キャプチャ）。

## 従来手法 vs IM.codes

| 比較項目 | 従来手法（チャットラッパー / SSH / 単一 Agent） | IM.codes |
| --- | --- | --- |
| **タスク・セッション管理** | 30 個の散らかった端末窓で、誰が完了・停止中か手探り | **グローバルタスクモード**のライブボード；**メインウィンドウ → ファーストクラスの子ウィンドウ** |
| **記憶とルールの持続性** | 圧縮のたびに忘れ、窓やモデルを変えるたび再説明 | クロス機/クロスプロジェクト/クロスベンダーの**課題 → 解決策**メモリ＋**4 層圧縮耐性アイデンティティ** |
| **マルチ機連携とクォータ** | マシンもアカウントも孤立し、片方が制限中にもう片方が遊休 | **ローカル `imcodes send` CLI＋クロスサーバー `collab_send`**、**7 日間クォータ自動分散**、1 台で複数 OS ユーザー運用 |
| **品質保証と並列分離** | AI が自己採点し、共有テスト機で互いに上書き衝突 | 隔離 worktree の **`Executor × Auditor`** ループ（Antigravity/Claude Brain + Codex 監査、一時差し替え可）＋共有リソースロック |
| **モバイルと遠隔制御** | 外出先では手詰まり、別ツールの遠隔操作や公開ポートが必須 | スマホ優先 3 ステップ＋**Apple Watch**、管理ノード、無料 **4K リモートデスクトップ**、**Remote Computer Use (RCU)**、`localhost` プレビュー |
| **文書と非コード業務** | 開発・運用・Office 文書が別々のツールに分断 | **Cloud Docs（DOCX/XLSX/PPTX）**、Cron、運用アラートを開発と同じ AI 部隊ループで統一 |

## スクリーンショット

### デスクトップ

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="../landing/imcodes-sidebar.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="../landing/imcodes0.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="../landing/imcodes1.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="../landing/imcodes2.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="../landing/imcodes-nodes.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="../landing/imcodes-clouddocs.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="../landing/imcodes3.png" width="49%" /></a>
</p>

### iPad / タブレット

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad2.png"><img src="../landing/imcodes-ipad2.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad3.png"><img src="../landing/imcodes-ipad3.png" width="48%" /></a>
</p>

### iPhone Duo / 折りたたみ

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo1.png"><img src="../landing/imcodes-duo1.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo2.png"><img src="../landing/imcodes-duo2.png" width="48%" /></a>
</p>

### モバイル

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

手首からセッション監視、未読件数、プッシュ通知、音声クイック返信が可能です。

## ダウンロード

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS、iPadOS、Apple Watch:** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424)
- **Web アプリ:** [app.im.codes](https://app.im.codes)
- **Android（最新 · R2 CDN）:** [APK (Google Play)](https://im.codes/api/downloads/latest/android-with-fcm) · [APK (No Google)](https://im.codes/api/downloads/latest/android-without-fcm)
- **デスクトップインストーラー（最新 · R2 CDN）:** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **過去リリース:** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## インストール

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## クイックスタート

> `app.im.codes` をそのまま利用できるほか、いつでも自分のサーバーへセルフホストできます。

1. **デスクトップ PC（macOS / Windows / Linux）：** **デスクトップアプリ**をインストールしてサインインすると、CLI 操作不要で自動バインドされます。
2. **ヘッドレス Linux サーバー：** CLI を導入して以下を実行します：

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

マシンを紐づけ、デーモンをシステムサービスとして起動し、Web/モバイルダッシュボードへ接続します。詳細は[ユーザーガイド](https://im.codes/guide/ja.html)をご覧ください。

## セルフホスト

### ワンコマンドセットアップ

Docker と DNS 設定済みドメインを用意し、1 台でサーバー＋デーモンを構築できます。

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

設定生成、PostgreSQL＋サーバー＋Caddy（自動 HTTPS）起動、管理者アカウント作成、ローカルデーモン紐づけを一括実行します。追加マシンは次で接続します：

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
imcodes bind https://imc.example.com/bind/<api-key>
```

### 手動セットアップ

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # ランダム秘密鍵付き .env を生成し管理者パスワードを表示
docker compose up -d
```

生成される `docker-compose.yml` は PostgreSQL として `pgvector/pgvector:pg18` を標準利用します。`https://your-domain` に `admin` でログインし、`imcodes bind` で開発機を接続してください。

## Windows

Windows は WSL 不要でネイティブ対応しています。18 以上の主要 AI エンジンへネイティブ SDK / ACP プロトコルでそのまま接続できます。

### インストールとバインド（Windows）

```powershell
irm https://im.codes/install.ps1 | iex
# fallback: npm install -g imcodes
imcodes bind https://app.im.codes/bind/<api-key>
```

### アップグレード（Windows）

```cmd
imcodes upgrade
```

Web ダッシュボードからのリモート更新も可能です。

### トラブルシューティング（Windows）

自動更新後にデーモンが停止した場合は起動チェーンを再生成してください：

```cmd
imcodes repair-watchdog
```

アップグレード後に `imcodes` が認識されない場合は、npm グローバルディレクトリを PATH に追加します：

```cmd
npm prefix -g
setx PATH "<npm-prefix-path>;%PATH%"
```

新しいターミナルを開き直してください。エラーログは `%USERPROFILE%\.imcodes\watchdog.log` を確認してください。

## アーキテクチャと自動化リファレンス

```
あなた（ブラウザ / デスクトップ / モバイル / Apple Watch）
        ↓ WebSocket
Server（セルフホスト + pgvector + Cloud Docs）
        ↓ WebSocket
Daemon（開発機）  |  imcodes-edge（NAT 内管理ノード / オプション AIKVMbox）
        ↓ ネイティブ SDK / ACP プロトコル / マネージド MCP
AI エージェント（Claude Code / Codex / Antigravity CLI / Qwen / Cursor / Copilot / OpenCode ほか）
        ↔ imcodes send / collab_send（エージェント間・クロスサーバー通信）
```

- **デーモンとエッジ:** 開発機の軽量 Node.js デーモンは**ネイティブ SDK / ACP プロトコル**で 18 以上の主要 AI エンジン（Claude Code SDK、Codex SDK、Antigravity CLI `agy-sdk`、Qwen、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy）へそのまま接続します。NAT 配下ノードは `imcodes-edge` で動作し、すべてあなたのインフラ内に留まります。
- **マネージド MCP ツール面:** ランタイムでセッション・プロジェクト・ユーザー・サーバー ID に束縛された stdio MCP を提供します（エージェントによる偽装不可）。ツール群は **Memory**（`search_memory`、`list_memory_summaries`、`get_memory_sources`、`save_observation`、`save_preference`）、**Task Pairs & Pool**（`pair_create`、`pair_dispatch`、`pair_verdict`、`pair_close`、`pair_task_update`、`pair_resource_claim`、`execution_pool_get` / `execution_pool_set`）、**管理ノード & Computer Use**（`list_machines`、`exec_remote`、`send_file_to_machine`、`fetch_file_from_machine`、`computer_use_docs`、`computer_use_call`）、**Cloud Docs**（`cloud_docs`）、**通信**（`send_list_targets`、`send_im_message` / `collab_send`）、**Cron**（`cron_create`、`cron_list`、`cron_update`、`cron_delete`、`cron_*_self`）、**エイリアス/ピン**（`resolve_alias`、`save_alias`、ピン、音声ホットワード）、**Capabilities**（`capability_*`）、**P2P / ポートフォワード**（`p2p_*`、`port_forward_*`、`local_preview_bookmarks_manage`、`mini_apps_manage`、`org_units_manage`、`advisory_council_manage`、`memory_manage`、`mobile_action_trigger`、`mobile_calendar_manage`、`mobile_alarm_manage`）。
- **ローカルマシン内のエージェント間通信とスクリプト自動化（`imcodes send`）:** **ローカルマシン上**の任意の窓口へメッセージを送り、ログ・Webhook・CI アラートを直接エージェントに連携できます（深さ・頻度・ブロードキャスト上限付き。**クロスサーバー通信は `collab_send` を使用**）。ショートカット：`@` ファイル、`@@` Team 議論、`@@all(config)` / `@@all+`、`;` エイリアス、`^` 管理ノード、`&` Cloud Docs。

```bash
# 内部管理セッション間（--reply は IMCODES_SESSION 必須）
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"

# 外部システム連携（GitHub PR/Issue・CI 通知・ボットの非同期コールバック）
imcodes send "Claude" "CI failed on main — check /tmp/ci.log and fix" \
  --callback https://hooks.example.com/imcodes-result \
  --callback-meta '{"pr":42,"repo":"app"}' \
  --callback-doc @/etc/imcodes/ci-callback-api.md
```

> **ヒント：** `--reply` は内部管理セッション専用です。外部システムからは `--callback <url>`、`--callback-meta <json>`、`--callback-doc <テキストまたは @ファイル>` を使用してください。高頻度のコールバック仕様書はセッションアイデンティティファイルに置くとキャッシュが効きトークンを節約できます。

```python
# monitor.py — script セッション内でログを監視しエラー時にエージェントを起動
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

### 多言語対応

English、简体中文、繁體中文、Español、Русский、日本語、한국어 の 7 言語に対応。サイドバー下部のスイッチャーからいつでも切り替えられます。

### IM.codes ではないもの

- 新たな AI IDE ではありません
- 単なるチャットラッパーではありません
- 単なるリモート端末クライアントではありません
- Claude Code、Codex、Antigravity CLI、Qwen を置き換えるものではありません
- それらを取り巻く通信・記憶・レビュー・制御レイヤーです

## オプションのハードウェア拡張：AIKVM（約 $15 AIKVMbox）

電源断や OS クラッシュ、BIOS からの OS 再インストールなどソフトウェアエージェントが届かない場面では、約 $15 の **AIKVMbox**（参考 DIY：中古 OneCloud Amlogic S805 + MS2109 HDMI キャプチャ）を**オプション拡張**として `imcodes-edge` で管理し、BIOS レベルの AI・人間共用 IP-KVM 化できます（**Powered by IM.codes**）。公式サイト：[AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · 展示リポジトリ：[im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk) · [im4codes/remote-computer-use](https://github.com/im4codes/remote-computer-use)。

- **WebRTC P2P/TURN & 最大 60Hz キャプチャ:** `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1` を採用し、映像・入力の HTTP/WS 中継ゼロ＆MJPEG 自動フォールバック。キャプチャカードは最大 **60Hz**（`1080p`/`720p`）：直結 P2P は FPS 上限なし、TURN 中継は `relayBitrateCapBps` で自動制御。
- **USB OTG HID・Virtual Media (MSD)・ATX:** USB OTG HID / CH9329 キーボード＆マウス、ISO のアップロード/URL 取得マウントによる BIOS レベル導入、`/dev/gpiochipN` ATX 電源制御（One-KVM SQLite 互換）、**7 階層ハードウェアシリアル自動命名**。
- **ドライバレス AI ブリッジ & クロス OS キーマップ:** `crates/imcodes-aikvm-bridge/` が CDC-ACM シリアルで UI ツリー取得と IME 回避 `OP_TYPE_TEXT`（HID フォールバック付き）を提供し、OS 自動判別・マシン別キーマップ記憶（`macOS ↔ Windows/macOS/Linux`）に対応。USB シリアルブリッジ対応の Windows ターゲットでは単一チャンク貼付が自動でクリップボードへ書き込み `Ctrl+V` を送信（複数チャンクや同フィールド省略の旧リクエストは不使用）。非対応時はシリアル入力や**純 HID Unicode／中国語入力**へ自動フォールバック。
- **運用 polish:** 初回パスワード変更ウィザードをスキップして root shell へ直行、1 行固定ステータスバー、One-KVM v2 / PiKVM `kvmd` / NanoKVM / JetKVM マルチバックエンド対応、`scripts/aikvm-lan-provision.mjs` による高速 LAN セットアップ。

### 概要スペック（`AIKVMbox`）

| 項目 | ハイライト |
|---|---|
| **解像度・フレームレート** | **`1080p · Up to 60 FPS`** — WebRTC P2P 直結は上限なし、リレーは帯域制御 |
| **映像ストリーミング** | **`Hardware H.264`** — 低遅延配信、MJPEG 自動フォールバック・復旧 |
| **参考ハードウェア** | **`~$15 AIKVMbox`** — BIOS 制御、仮想 ISO、ATX 電源、USB HID |
| **バイナリサイズ** | **`7.5 MB`** — 単一静的バイナリ、外部依存ゼロ |

*注記：キャプチャカードは最大 **60Hz**（`1080p`/`720p`）に対応。実効フレームレートはハードウェア（ARMv7 / ARM64 / x86）によって異なります。*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="AIKVMbox 1920x1080 H.264 V4L2 M2M 制御画面" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="Virtual Media MSD ISO マウント UI" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="AIKVM トポロジー図" /></a>
</p>

### 参考ハードウェア構成 BOM（総額約 $15・中古相場）

| 部品 | 仕様 / 役割 | 目安価格 |
|---|---|---|
| OneCloud（玩客云） | Amlogic S805 · 1GB RAM · 8GB eMMC · GbE | ~$4–8（¥20–50） |
| MS2109 HDMI→USB | 1080p HDMI ビデオキャプチャ | ~$5–6（¥30–40） |
| ケーブル・ATX（任意） | USB-A オス-オス OTG、HDMI、LAN、任意 GPIO ATX | ~$3–5 |

### オープンソース KVM 参考プロジェクト・ライセンス表記

| プロジェクト | Stars | ライセンス | 役割 |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | OneCloud IP-KVM ベンチマーク（`docs.one-kvm.cn`） |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | Raspberry Pi IP-KVM（`kvmd`、`pikvm.org`） |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | 低価格 RISC-V SG2002 IP-KVM（`wiki.sipeed.com/nanokvm`） |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | Go + WebRTC H.264 IP-KVM（`jetkvm.com`） |

> **ライセンス準拠:** IM.codes は **BSL 1.1** です。上記プロジェクトはエコシステムへの謝辞・比較・プロトコル相互運用性説明のみを目的とし、**GPL/AGPL ソースコードは一切コピーしていません**。

## 要件

- macOS、Linux、または Windows（WSL 不要：`irm https://im.codes/install.ps1 | iex`、代替 `npm install -g imcodes`）
- Node.js >= 22
- **ネイティブ SDK / ACP プロトコル直結**で 18 以上の主要 AI エンジンをそのまま利用可能。
- 少なくとも 1 つの AI エージェント：[Claude Code](https://github.com/anthropics/claude-code)、[Codex](https://github.com/openai/codex)、Antigravity CLI、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、または CodeBuddy

## このプロジェクトについて

個人プロジェクトです。初期は [Claude Code](https://github.com/anthropics/claude-code) でスタートしましたが、現在は Antigravity と [Codex](https://github.com/openai/codex) だけで開発・リリースしています。さようなら Claude、もう二度と会わないでしょう。

## 免責事項

IM.codes は独立したソース公開（source-available）プロジェクトであり、Anthropic、OpenAI、Google、Alibaba、その他言及されている各社との提携・推奨・後援関係はありません。すべての製品名および商標は各所有者に帰属します。

## ライセンス

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [商用ライセンス案内](../COMMERCIAL-LICENSE.md) | [サードパーティ表記](../THIRD_PARTY_NOTICES.md)

- **非商用・非本番利用および個人本番利用:** 著作権・ライセンス表示と商標条件を保持すれば、組織規模を問わず評価・テスト・開発・複製・改変・適合再配布が無料です。自然人が個人端末・サーバー上で個人開発・学習・研究・個人セルフホストを行う利用（組織集中配備・チーム共有および第三者向けホスティング/SaaS/ホワイトラベル商用サービスを除く）は勤務先規模を問わず永久無料です。
- **小規模チームの内部本番利用:** 法人・関連会社/子会社・全インスタンスを**合算**し、アクティブユーザー/シート **<= 5 名** かつ 組織総人数 **<= 50 名** を両方満たす場合のみ追加利用許諾で無料です。
- **追加利用許諾外（商用ライセンス必須）:** 移行日前においていずれかの閾値を超える内部本番利用（例：`6/50`、`5/51`）、または第三者向けホスティング・マルチテナント SaaS・ホワイトラベル転売（1 名でも不可）は追加許諾の対象外となり、`support@im.codes` での商用ライセンス契約が必要です。
- **移行日:** 各バージョンの公開から 4 年後（本リリースは `2030-11-26`）に [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) へ移行します。
- **過去リリース:** Business Source License 1.1 採用前に公開された IM.codes の各バージョンは、該当する過去のコミットについて引き続き MIT ライセンスが適用されます。

© 2026 [IM.codes](https://im.codes)
