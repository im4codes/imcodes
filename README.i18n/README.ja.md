# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

**セルフホスト・ソース公開・ベンダーロックインなしの AI Force ワークベンチ：クロスベンダー Task Pairs & Execution Pool、NAT 越え制御対象ノード & Computer Use、内蔵 4K リモートデスクトップ、Cloud Docs + ONLYOFFICE、リアルタイムチーム共同作業。**

> 1つの AI と話すのは終わり。AI Force を指揮せよ。<br>
> ひとつのワークベンチから、あらゆるモデルとマシンを意のままに。<br>
> — IM.codes

IM.codes は AI エージェント、リモートマシン、チームドキュメントをひとつのリアルタイム・ワークベンチに統合します。**セルフホスト・ソース公開（[BSL 1.1](#ライセンス)）・ベンダーロックインなし** —— メモリ、コード、ドキュメント、ツールはすべて自分のインフラに残り、任意の AI モデルやプロバイダー（[Claude Code](https://github.com/anthropics/claude-code)、[Codex](https://github.com/openai/codex)、Antigravity CLI、[OpenClaw](https://openclaw.com)、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy など）をいつでも自由に切り替えられます。

> これは翻訳版です。**正式な内容は英語版 README（`../README.md`）です。** 差異がある場合は英語版を優先してください。

## コア機能の全体像

| コア機能 | 提供する価値 |
|---|---|
| **Task Pairs & クロスベンダー Execution Pool（Pair）** | フラッグシップ Brain が要件を依存 Brief とチェックリストに分解し、ネイティブ Split View で独立した `Executor × Auditor` ペアを配車。単一モデルの盲点を補い、プロバイダー間で利用量を分散しレート制限時は実行プール設定に沿って切り替え、構造化 `PASS` / `REWORK` で収束させます。 |
| **制御対象ノード & AI Computer Use（OCU）** | パブリック IP・VPN・ポート開放なしで、NAT 配下の Linux / Windows / macOS マシンを AI 操作ノード化。スコープ付き `exec_remote`、直接/リレーファイル転送、`computer_use_call` による GUI・CDP ブラウザ自動化（`^^(nodeId)`）。 |
| **内蔵 4K リモートデスクトップ（`AIDesk`）× `AIKVM`** | 別途課金なしで標準内蔵。最大 **16** 台同時監視のマルチホスト Desktop Wall に加え、**AIKVM（約 $15 AIKVMbox）** 連携で BIOS→OS 全層をカバーします。 |
| **AIKVM（約 $15 AIKVMbox IP-KVM）** | 約 $15 の **AIKVMbox**（参考ハードウェア：中古 OneCloud + MS2109）上で `imcodes-edge` が管理する BIOS レベル AI・人間 IP-KVM：`V4L2 M2M` H.264 + MJPEG 自動フォールバック、Virtual Media (MSD)、ATX GPIO、ドライバレス CDC-ACM `imcodes-aikvm-bridge`、マルチバックエンド対応。公式サイト：[AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · リポジトリ：[aikvm](https://github.com/im4codes/aikvm) · [aidesk](https://github.com/im4codes/aidesk)。 |
| **Cloud Docs & 共同編集（ONLYOFFICE）** | Cloud Docs + ONLYOFFICE + DocBuilder を内蔵。仕様書・手順書・AI Skills を管理し、`&` ピッカーでチャットへ直接注入し、DOCX/XLSX/PPTX/Markdown を共同編集・変換・共有します。 |
| **リアルタイムチーム共同作業** | チーム専用の開発PC、制御対象ノード、ライブセッション/サブセッション、Cloud Docs 上でユーザーやグループ単位にリアルタイム共同作業（`viewer` / `participant`）、ワンクリックで取り消し可能。プライベートグループで個人・自宅マシンを分離します。 |
| **3画面連携 & iPhone Duo** | デスクトップ、タブレット、**iPhone Duo / 折りたたみデュアル画面**、モバイル、Apple Watch 間でタブやパネルをシームレスに同期します。 |

## スクリーンショット

### デスクトップ

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="../landing/imcodes-sidebar.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="../landing/imcodes0.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="../landing/imcodes1.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="../landing/imcodes2.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="../landing/imcodes-nodes.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="../landing/imcodes-clouddocs.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="../landing/imcodes3.png" width="24%" /></a>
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

Apple Watch ではセッションの素早い確認、未読件数、プッシュ通知、手首からのクイックリプライに対応します。

## Task Pairs とクロスベンダー Execution Pool

単一チャットで単一モデルに頼るのではなく、規律あるエンジニアリングチームとして複数の AI モデルを統率します。

- **Brain による分解と依存管理。** フラッグシップ Brain が要件を依存 Brief と番号付きチェックリスト（`pair_create`、`pair_task_update`）に分解し、独立した worktree やタスクディレクトリへ配車します。
- **クロスベンダー Execution Pool。** Claude Code、Codex、Antigravity CLI、Qwen などの主力・補助モデルを混成し、単一モデルの盲点を補いながらプロバイダー間で利用量を分散し、レート制限時は設定済みの Execution Pool に沿って切り替えます。
- **ネイティブ Split View（Executor × Auditor）。** 実装と独立監査を左右で同時に確認でき、チェックリスト更新と `PASS` / `REWORK` 判定で収束します。
- **Global Task Mode & ロックインなし。** サーバー横断のパイプラインを統括し、モデルやプロバイダーをいつでも自由に切り替えられます。

## 制御対象ノード & 内蔵 4K リモートデスクトップ（`AIDesk` × `AIKVM`）

パブリック IP・VPN・ポート開放不要で、NAT 配下の Linux / Windows / macOS を AI 操作ノードかつ人間向けリモートデスクトップにします。**AIDesk**（OS 層 4K）と直下の **AIKVM**（BIOS 層 `~$15 AIKVMbox`）で BIOS 復旧からデスクトップ操作まで一貫対応します。

- **1つの AI Force で複数マシンを操作。** 会話中で `^`（または `^^(nodeId)`）を指定し、`exec_remote` コマンド、ファイル転送、`computer_use_call` + [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use)（Leo, MIT）による GUI・CDP 操作を実行します。
- **内蔵 4K リモートデスクトップ。** ブラウザやスマートフォンから Windows / macOS / Linux デスクトップを 4K で操作可能。
- **マルチホスト Desktop Wall（最大 16 台）。** 最大 16 台のホスト画面を 1 画面で同時監視・切替でき（スクリーンショットは 4 分割表示例）、最終制御権は常に人間が握ります。
- **独立認証 & 即時取り消し。** ノードごとに独立資格情報を持ち、ワンクリックで無効化・取り消しできます。

## AIKVM — BIOS レベル IP-KVM（約 $15 AIKVMbox）

約 $15 の **AIKVMbox**（参考ハードウェア：中古 Amlogic S805 + MS2109 HDMI キャプチャ）を `imcodes-edge` 管理の BIOS レベル AI・人間 IP-KVM ノードに変えます（**Powered by IM.codes**）。公式サイト：[AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · リポジトリ：[im4codes/aikvm](https://github.com/im4codes/aikvm) · [aidesk](https://github.com/im4codes/aidesk)。

- **WebRTC P2P/TURN & 最大 60Hz キャプチャ：** `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1` を宣言し、HTTP/WS 映像・入力リレーゼロで画質・FPS 設定と `relayBitrateCapBps` 帯域制御を再利用（MJPEG 自動フォールバック付き）。キャプチャカードは最大 **60Hz**（`1080p`/`720p`）ネイティブ対応（直接 P2P は人為的 FPS 上限なし、リレーは帯域制御）。
- **USB OTG HID・仮想メディア (MSD)・ATX：** USB OTG HID / CH9329 キーボード＆マウス、ISO アップロード／URL 取得マウント、ネイティブ `/dev/gpiochipN` ATX 制御＋既存 One-KVM SQLite 自動互換読込、**7 段階ハードウェアシリアル自動命名**で複数台の `AIKVMbox` を識別。
- **ドライバレス AI ブリッジ & クロス OS キー配列：** `crates/imcodes-aikvm-bridge/` が Windows CDC-ACM 経由で UI ツリー取得と IME 回避 `OP_TYPE_TEXT` を提供（未接続時は USB HID 自動フォールバック）；OS 自動検出／個別記憶で `macOS ↔ Windows/macOS/Linux` キー配列を整合。
- **運用とコンソール改善：** 初回パスワード設定をスキップし直接 root シェルへ入る端末（Armbian フック読取専用判定）、映像高さを保つ固定 1 行ステータスバー、One-KVM v2 / PiKVM（`kvmd`）/ NanoKVM / JetKVM アダプタ対応＋`scripts/aikvm-lan-provision.mjs`。

### 主な仕様（`AIKVMbox`）

| 項目 | 概要 |
|---|---|
| **解像度・フレームレート** | **`1080p · 最大 60 FPS`** — WebRTC P2P 直結は人為的な FPS 上限なし、リレーは帯域に応じて制御 |
| **映像ストリーミング** | **`ハードウェア H.264`** — 低遅延で滑らかな映像、異常時は MJPEG 自動フォールバック＆復旧 |
| **参考ハードウェア** | **`約 $15 AIKVMbox`** — BIOS レベル操作、仮想 ISO、ATX 電源、USB HID |
| **バイナリサイズ** | **`7.5 MB`** — 単一の静的ファイル、依存ゼロ、プラグ＆プレイ |

*注記：キャプチャカードはネイティブ最大 **60Hz**（`1080p`/`720p`）対応。実際のフレームレートはハードウェア性能により異なります（ARMv7 / ARM64 / x86）。*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="AIKVMbox 1920x1080 H.264 V4L2 M2M 制御画面" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="Virtual Media MSD 画面" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="AIKVM トポロジー図" /></a>
</p>

### 参考ハードウェア構成（合計約 $15、中古相場）

| 構成部品 | 仕様 / 役割 | 参考価格 |
|---|---|---|
| OneCloud | Amlogic S805 · 1GB RAM · 8GB eMMC · GbE | 約 $4–8 |
| MS2109 HDMI→USB | 1080p HDMI キャプチャドングル | 約 $5–6 |
| ケーブル・ATX（任意） | USB OTG 両端オス、HDMI、LAN、任意 GPIO ATX | 約 $3–5 |

### オープンソース KVM 参照とライセンス表記

| プロジェクト | Stars | ライセンス | 役割 |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | OneCloud IP-KVM の定番（`docs.one-kvm.cn`） |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | Raspberry Pi IP-KVM エコシステム（`kvmd`, `pikvm.org`） |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | 低価格 RISC-V SG2002 IP-KVM（`wiki.sipeed.com/nanokvm`） |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | Go + WebRTC H.264 IP-KVM（`jetkvm.com`） |

> **ライセンス準拠：** IM.codes は **BSL 1.1** です。上記プロジェクトはエコシステムへの謝辞、比較、プロトコル相互運用のみを目的とし、**GPL/AGPL ソースコードは一切コピーしていません**。

## Cloud Docs & 共同編集

ONLYOFFICE と DocBuilder を統合した Cloud Docs により、仕様書、Runbook、AI Skills をコードと同じワークベンチで管理できます。

- **`&` ピッカーでチャットへ直接注入。** `&` を入力してドキュメントを選択、または `cloud_docs` MCP ツールから読み取り・作成・編集・変換・共有を実行。
- **ONLYOFFICE + DocBuilder。** DOCX / XLSX / PPTX / Markdown の共同編集と変換に対応します。

## リアルタイムチーム共同作業（PC・サーバー・デスクトップ）

リモートデスクトップやペアプログラミングのように、チーム専用の開発PC、制御対象ノード、ライブセッション、サブセッション、Cloud Docs 上でユーザーまたはグループ単位にリアルタイムで協働できます。

- **ロール制御と即時取り消し。** 閲覧専用の `viewer` と許可された開発マシン上でペア作業・指示送信・ノード操作が可能な `participant` を切り替え、協働メッセージにアクターを明示し、ワンクリックで取り消せます。
- **プライベートグループ。** 個人や自宅のマシンをチーム共同作業ワークスペースから完全に分離できます。

## ダウンロード

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS・iPadOS・Apple Watch:** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424)（セッション一覧、未読数、手首からのクイック返信）
- **Web アプリ:** [app.im.codes](https://app.im.codes)
- **Android（最新版 · R2 CDN）:** [APK（Google Play）](https://im.codes/api/downloads/latest/android-with-fcm) · [APK（Google なし）](https://im.codes/api/downloads/latest/android-without-fcm)
- **デスクトップインストーラー（最新版 · R2 CDN）:** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **過去バージョン:** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## なぜ作ったか

デスクを離れると、多くの coding-agent workflow は途切れます。agent は端末で動き続けていても、続きの操作には SSH、`tmux attach`、リモートデスクトップなどが必要になります。

それは問題の半分にすぎません。複雑な coding-agent 作業には、より安定した判断も必要です。単一モデルは慣れた型に寄り、問題を見落としたり、難しいタスクで出力が不安定になったりします。provider を切り替えると新しい視点は得られますが、共有コンテキストがなければ流れやプロジェクト記憶も失われます。

[IM.codes](https://im.codes) はその両方のために作られています。そうした session をモバイルや Web から手の届く場所に保ち、ターミナルを開き、ファイルや Git 変更を確認し、別デバイスで localhost をプレビューし、作業完了時に通知を受け取り、別の人を同じ session や server に招待し、複数の agent を並行して動かせます。さらに、下の「Shared Agent Context とメモリ」と「クロスモデル監査と Team ディスカッション」を組み合わせます。永続的なリコールは完了作業の要約メモリから来て、Team ディスカッションはコードが入る前の構造化されたクロスモデルレビューです。出力を完璧にはしませんが、単一モデルの盲点を減らし、複雑な作業をより多くのレビューで収束しやすくします。

これは別の AI IDE ではなく、単なる遠隔ターミナルでもありません。端末ベースの coding agents を取り巻くメッセージング、メモリ、レビューのレイヤーです。

## OpenSpec Auto Deliver

OpenSpec ベースの変更では、Auto Deliver が change folder を end-to-end の監督付き delivery run に変えます: proposal/spec review、実装、検証、Team audit、自動モジュール採点、rework gate、見える最終 handoff まで扱います。

- **ワンクリックの change pipeline。** transport-backed coding session から起動します。IM.codes は owner session を解決し、衝突を避けるため Team lane をロックし、`tasks.md` を読み、UI に live run projection を表示します。
- **実装前の spec audit。** 任意の proposal/spec audit-repair は通常の Team flow（既定 `audit>review>plan`）を使い、chat summary ではなく authoritative JSON を読みます。
- **タスク駆動の実装ループ。** daemon は同じ session に focused implementation prompt を送り、その OpenSpec change だけを扱い、checked/unchecked tasks を追跡し、project manifests から見つけた安全な validation command 候補を表示します。
- **自動モジュール採点。** 各 audit は `spec`、`tasks`、`implementation`、`tests`、`risk` の structured scores を出し、evidence と summary は run details に表示されます。
- **実装 audit と rework gate。** 採点付き final verdict — `PASS`、`REWORK`、`BLOCKED` — により、pass するか、limit 内で repair するか、人間判断に戻すかを決めます。
- **Fail-closed と人間の最終制御。** audit output 不正、limit 到達、manual interference、Team state 不整合、tasks unreadable では human input を求めます。code の stage、commit、push は行いません。

## 協調プログラミング

現在のタブ、サブセッション、またはチームの開発サーバー全体で他のメンバーとリアルタイムに共同作業できます。`viewer` は read-only review、`participant` は対象 session でのペア作業や prompt 送信に使います。協働メッセージには actor label が付き、access は UI で降格または取り消しできます。

## Shared Agent Context とメモリ

IM.codes は完了済みのエージェント作業を継続的に再利用可能な記憶へ変換し、そのコンテキストを後続セッションへ戻します。

- **保存するのは 問題 → 解決 の要約であり、ログのノイズではありません。** 記憶化されるのは最終的な `assistant.text` のみで、ストリーミング delta、tool call、tool result、中間ノイズは除外されます。
- **個人メモリは任意でクラウド同期できます。** 生データと処理済みメモリは常にローカルに残り、処理済み要約だけをユーザー単位のクラウドプールへ同期してデバイス間で共有できます。
- **Enterprise Shared Context は検索・閲覧可能です。** チームは知見を workspace / project スコープに公開し、UI 上で検索・統計確認できるため、見えない prompt 文字列として埋め込まれたままになりません。これはまだ継続開発中で、完全な本番テストは終わっていません。
- **多言語リコール。** ローカルのセマンティック検索と pgvector ベースのサーバーリコールは多言語 embedding を使うため、日本語・英語・中国語・韓国語・スペイン語・ロシア語をまたいで関連修正を見つけられます。
- **メッセージ送信時とセッション起動時に自動注入。** 関連履歴は送信前と起動時の両方で自動注入され、timeline カードに注入理由、関連度スコア、再利用回数、最終使用時刻まで表示されます。
- **ユーザーから見えて制御できる。** Shared Context UI では raw events、processed summaries、cloud memory、enterprise memory を分けて表示し、検索、プレビュー、archive/restore、処理設定を操作できます。

## 管理対象 MCP ツール

IM.codes は、対応する SDK 型 provider に daemon 管理の stdio MCP server を公開します。Agent は同じ runtime scope のツール面で、メモリ、Task Pairs & Execution Pool オーケストレーション、制御対象ノード & Computer Use（OCU）、Cloud Docs、agent 間メッセージ、スケジュール実行、Capability 管理、プライベートエイリアス、メッセージピン留め、音声ホットワード、P2P ポート転送を安全に利用でき、生の auth token や一時的な shell command は不要です。

- **メモリ検索・出典・書き込み。** `search_memory` と `list_memory_summaries` が呼び出し元スコープのメモリ空間を検索し、`get_memory_sources` が該当ヒットを出典スニペットへ展開します。`save_observation` と `save_preference` は有用な事実、決定事項、ユーザー設定を保存します。
- **Task Pairs と Execution Pool。** `pair_create`、`pair_dispatch`、`pair_verdict`、`pair_close`、`pair_task_update`、および `execution_pool_get` / `execution_pool_set` がプロバイダー横断の独立した `Executor × Auditor` ペアを統括します。
- **制御対象ノードと AI Computer Use。** `list_machines`、`exec_remote`、`send_file_to_machine`、`fetch_file_from_machine`、`computer_use_docs`、`computer_use_call` が NAT 配下のマシンと GUI/CDP 自動化を安全に操作します。
- **Cloud Docs と共同作業ツール。** `cloud_docs` により ONLYOFFICE / DocBuilder 文書の一覧・閲覧・作成・変換・編集・共有を行えるほか、プライベートエイリアス（`resolve_alias`、`save_alias`）、Capability 管理（`capability_*`）、メッセージピン、音声ホットワード、P2P / ポート転送（`p2p_*`、`port_forward_*`）も利用できます。
- **Agent messaging と Cron 実行。** `send_list_targets` と `send_im_message`（`send_message`）が保護された `imcodes send` パイプライン経由で兄弟セッションと連携し、`cron_create`、`cron_list`、`cron_update`、`cron_delete`（および `cron_*_self`）が期限・タイムゾーン対応の予約送信を管理します。
- **Runtime-bound identity と可視性。** Tool call は runtime で現在の session、project、user、server に束縛され、ルーティングや名前空間の偽装を防止します。Shared Context UI はプロバイダーごとの準備状態、ゲート状況、降格理由、マスク済み最近の呼び出しを表示します。

## 監督付き実行と Auto Audit

IM.codes は、自分で書いた supervisor の指示で、対応する agent session をターン単位で駆動できます —— 各完了ターンを idle 境界で構造化判定し、auto-continue するか、制御を返すか、audit ループを起動するかを決定します。毎ラウンド手動で "continue" を打つ必要はありません。

- **セッション単位の Auto モード。** `off`、`supervised`、`supervised_audit` をセッションごとに設定でき、全体に一つの方針を強制しません。
- **idle 境界での完了判定。** ターン完了時に IM.codes は `complete`、`continue`、`ask_human` を判定し、次の continue prompt を同じ session に送り返せます。
- **fail-closed な自動化。** Auto supervision は timeline/footer に可視のまま残り、構造化された判定を使い、タイムアウト・不正出力・設定不備時には推測せずユーザーへ制御を返します。
- **任意の audit → rework ループ。** `supervised_audit` では、完了ターンを自動で監査パイプラインに通し、必要なら同じ session に手戻り brief を戻してから制御を返せます。
- **グローバル既定値 + セッションごとの上書き。** 既定の supervisor backend/model/timeout を一度決めておき、必要に応じて backend/model/timeout・監査モード・カスタム指示を各 session で上書きできます。
- **実際の IM.codes workflow を前提。** Auto supervision は OpenSpec 作業、Team レビュー/議論、`imcodes send` によるエージェント間連携を「人間待ち」の理由ではなく、エージェントが続けるべき正当な次の一手として扱います。

## 主な機能

### プライベートエイリアス

ユーザー所有の再利用可能なテキスト断片を保存し、composer で `;` を入力して検索するか、`;;(name)` マーカーを直接挿入できます。メッセージにはマーカーが表示されたまま、IM.codes が値を帯域外で解決して agent に渡します。Agent は managed MCP tools からエイリアスの作成・検索・編集・解決もできます。一覧取得はメタデータのみを返すため、1 回の呼び出しですべての値がモデルコンテキストへ流出しません。

### 制御対象ノード

1 台または複数のコンピューターを登録し、`^` で対象を選ぶ（または `^^(name)` を直接挿入する）と、認可された agent が選択したマシンで作業できます。scoped command、個別ファイル転送、型付き Computer Use を同じ会話から利用でき、コンピューター群の操作と連携に適しています。実行権限は所有者が管理・取り消しでき、ノードごとに独立した認証情報を使い、通常の server/session 一覧から分離されます。ダウンロードリンクは期限切れになりますが、インストーラーは保存して再利用できます。

### 内蔵 4K リモートデスクトップ

対応する **Windows、macOS、Linux** の制御対象ノードおよびサーバーは、認可された Owner と Participant にブラウザおよびモバイル上でライブ 4K リモートデスクトップを提供します——最大 16 台を同時監視・切替できるマルチホスト Desktop Wall も標準搭載しています（スクリーンショットは 4 分割表示例）。操作/閲覧モード、ディスプレイ・解像度・画質の切り替え、複数ユーザーでの共同閲覧・操作に対応し、モバイルではタッチナビゲーションと仮想マウスでスマートフォンやタブレットから快適に操作できます。

リモートデスクトップは最適な接続経路を自動選択し、直接経路が使えない場合は自動でフォールバックします。権限はいつでも取り消せ、最終制御権は常に人間が保持します。

### Computer Use とブラウザ自動化

対応 SDK agent は型付き Computer Use tool でデスクトップアプリを操作できます。クロスプラットフォームのデスクトップアプリ操作には、Leo（[iFurySt](https://github.com/iFurySt)）による MIT ライセンスの [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use) を統合しています。この統合機能について同プロジェクトに明確なクレジットを表します。

ブラウザ自動化は別個に IM.codes が実装した Chrome DevTools Protocol（CDP）ベースの機能です。ページの起動、検査、移動、クリック、入力、スクリプト評価に対応し、既定では構造化テキストを返し、要求時のみスクリーンショットを添付します。管理対象ブラウザはローカルループバック限定の CDP endpoint も公開するため、ローカルの Python / Node script が同じ実行中の browser instance を再利用できます。

### リモートターミナル
SSH、VPN、ポート開放なしで、任意のブラウザから agent session の端末に完全アクセスできます。

### ファイルブラウザと Git 変更表示
プロジェクトツリーの閲覧、ファイルのアップロード / ダウンロード、差分確認、安全な HTML クイックプレビューができます。チャット内のローカル画像リンクはインラインで表示され、クリックするとフローティング表示で拡大できます。

### ローカル Web プレビュー
ローカルの開発サーバーをデプロイせずに他の端末から表示できます。

### モバイル、Watch、通知
生体認証、push 通知、shell session の入力、Apple Watch での素早い確認と返信に対応します。

### OpenSpec Auto Deliver
spec-driven change を structured pipeline で進めます: proposal/spec audit、implementation prompts、manifest-aware validation hints、Team audit/rework、spec/tasks/implementation/tests/risk の自動採点、fail-closed handoff。

### 協調プログラミング
live session で他のメンバーと pair programming したり、viewer/participant roles で scoped dev server workspace に複数人を招待できます。

### クロスモデル監査と Team ディスカッション
単一モデルの出力を盲信すべきではありません。Team ディスカッションでは、異なるプロバイダーや思考スタイルを持つ複数の agent が、コードを書く前に同じコードベースで協調分析を行います。各ラウンドはカスタマイズ可能なマルチフェーズパイプラインに従い、各 agent は前の貢献をすべて読んだ上で出力します。異なるモデルは異なる種類の問題を発見します。このクロスプロバイダー相互審査により、実装前に単一モデルが見落としがちな問題を発見し、手戻りを減らせます。

組み込みモードは `audit`（構造化された audit → review → plan パイプライン）、`review`、`discuss`、`brainstorm` で、独自のフェーズ構成も定義可能。Claude Code、Codex、Antigravity CLI、Qwen で動作します。

### Streaming Transport Agents
[Claude Code SDK](https://github.com/anthropics/claude-agent-sdk-typescript)、[Codex SDK](https://github.com/openai/codex/tree/main/sdk/typescript)、Antigravity CLI（`agy-sdk`）、[OpenClaw](https://openclaw.com)、[Qwen](https://github.com/QwenLM/qwen-agent)、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes ACP、Pi、Muse Code、CodeBuddy など 15 種類以上の CLI および SDK/transport 対応エージェントに対し、ネットワークプロトコル・ACP・ローカル SDK を通じたネイティブストリーミング（リアルタイムデルタ、ツール呼び出し追跡、セッション復元）を提供します。

> **OpenClaw について:** `imcodes connect openclaw` は現在 macOS でのみ検証済みです。

### 管理対象 MCP ツール面
対応する SDK および ACP プロバイダーは、IM.codes が管理するランタイムスコープ付き MCP ツール面を自動で受け取ります：Memory（検索・要約・出典参照・観察・設定）、Task Pairs & Execution Pool、制御対象ノード & AI Computer Use（OCU）、Cloud Docs（`cloud_docs`）、Agent 間通信（`send_im_message` / `send_list_targets`）、Cron スケジュール（`cron_*`）、Capability、プライベートエイリアス、ピン留め、音声ホットワード、P2P ポート転送。UI にはプロバイダーごとの ready/degraded 状態が表示され、各モデルで利用可能なツール群を確認できます。

### Agent 間通信
`imcodes send` により、ある agent から別の agent へレビューやテスト依頼を直接送れます。

同じ flow は MCP でも SDK 型 agent に公開されます。`send_list_targets` が有効な sibling target を見つけ、`send_message` が scoped text、file references、reply requests、broadcasts を送ります。生の routing credential は公開されません。

```bash
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"
```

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

### スマート `@` ピッカー
`@` でファイル検索、`@@` で Team 対象の agent を選択できます。

### 複数サーバー / 複数セッション管理
複数の開発マシンをひとつのダッシュボードで扱えます。

### Discord 風サイドバー
サーバー切り替え、階層的な session tree、未読バッジ、固定パネルを備えます。

### 固定パネル
ファイルブラウザ、リポジトリページ、sub-session チャット、ターミナルをサイドバーに固定できます。

### リポジトリダッシュボード
Issue、PR、branch、commit、CI/CD run をアプリ内から確認できます。

### 定期タスク（Cron）
cron 形式で agent workflow を自動化できます。

SDK 型 agent も MCP 経由で同じ scheduler を操作できます。`cron_create`、`cron_list`、`cron_update`、`cron_delete` により、reminder、recurring check、delegated review、follow-up の structured send を作成でき、現在の project/session identity に束縛されたまま動作します。

### 端末間同期
タブ順序や固定パネルはサーバー経由で複数端末に同期されます。

### 国際化
UI は 7 言語に対応しています。

### OTA アップデート
Daemon は npm 経由で自己更新でき、Web UI からも実行できます。

## IM.codes ではないもの

- 別の AI IDE ではない
- 単なるチャットラッパーではない
- 単なるリモートターミナルクライアントではない
- Claude Code、Codex、Antigravity CLI、OpenClaw、Qwen の代替ではない
- それらを囲むメッセージング / 制御レイヤーである

## アーキテクチャ

```
You (browser / mobile)
        ↓ WebSocket
Server (self-hosted)
        ↓ WebSocket
Daemon (your machine)
        ↓ tmux / transport / managed MCP
AI Agents (Claude Code / Codex / Antigravity CLI / OpenClaw / Qwen / Cursor / Copilot / OpenCode など)
        ↔ imcodes send (agent-to-agent)
```

Daemon は開発マシンおよび NAT 配下の制御対象ノード上で動作し、tmux / ConPTY による process-backed sessions と、SDK・ACP・network protocols による transport-backed sessions（Claude Code SDK、Codex SDK、Antigravity CLI、OpenClaw gateway、Qwen、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy）を管理します。また、runtime-scoped の Memory、Task Pairs、制御対象ノード/OCU、Cloud Docs、Send、Cron、Capability、エイリアス、ピン留め、音声ホットワード、P2P ツールを対応プロバイダーに公開する managed MCP server も所有します。Self-host Server は各デバイスと daemon 間の接続、Cloud Docs、4K リモートデスクトップストリームを中継します。データはすべて自分のインフラに留まります。

## インストール

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## クイックスタート

> **Self-host を強く推奨します。** 共有インスタンス `app.im.codes` は評価用途のみです。

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

このコマンドはマシンをバインドし、daemon を起動し、システムサービスとして登録して、Web / モバイルのダッシュボードに表示します。

### OpenClaw 接続

OpenClaw がローカルで動作している場合、daemon マシン上で IM.codes を OpenClaw gateway に接続できます。

```bash
imcodes connect openclaw
```

このコマンドは次を行います。

- 既定で `ws://127.0.0.1:18789` に接続
- `~/.openclaw/openclaw.json` の token を自動再利用
- OpenClaw の main / child session を IM.codes に同期
- `~/.imcodes/openclaw.json` に設定を保存
- daemon を再起動して自動再接続を有効化

```bash
imcodes connect openclaw --url ws://127.0.0.1:18789
OPENCLAW_GATEWAY_TOKEN=... imcodes connect openclaw
imcodes connect openclaw --url wss://gateway.example.com
```

注意:

- TLS なしのリモート `ws://` には `--insecure` が必要
- `imcodes disconnect openclaw` で保存設定を削除して切断可能
- このフローは現在 macOS でのみ検証済み

## Self-Host

### ワンコマンドセットアップ

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

### 手動セットアップ

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # generates .env with random secrets, prints admin password
docker compose up -d
```

生成される `docker-compose.yml` は PostgreSQL に `pgvector/pgvector:pg18` を使用します。

## Windows（実験的）

```powershell
irm https://im.codes/install.ps1 | iex
# fallback: npm install -g imcodes
imcodes bind https://app.im.codes/bind/<api-key>
```

```cmd
imcodes upgrade
```

```cmd
imcodes repair-watchdog
```

```cmd
npm prefix -g
```

```cmd
setx PATH "<npm-prefix-path>;%PATH%"
```

```
%USERPROFILE%\.imcodes\watchdog.log
```

## 要件

- macOS または Linux
- Windows（実験的、ConPTY 経由）
- Node.js >= 22
- Linux / macOS では tmux
- Claude Code（CLI または SDK）、Codex（CLI または SDK）、Antigravity CLI、OpenClaw、Qwen、Qoder、GitHub Copilot、Cursor、OpenCode、Grok、Kimi、DeepSeek、Hermes、Pi、Muse Code、CodeBuddy のいずれか 1 つ以上

## このプロジェクトについて

個人プロジェクトです。私はほとんどコードを書いていません。ほぼ全てを [Claude Code](https://github.com/anthropics/claude-code) が構築し、[Codex](https://github.com/openai/codex) と Antigravity CLI も重要な貢献をしています。

## 免責事項

IM.codes は独立したソース公開（source-available）プロジェクトであり、Anthropic、OpenAI、Google、Alibaba、OpenClaw などとは提携・承認・支援関係にありません。

## ライセンス

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [商用ライセンス案内](../COMMERCIAL-LICENSE.md) | [サードパーティ表記](../THIRD_PARTY_NOTICES.md)

- **非本番利用および個人本番利用:** 著作権・ライセンス表示と商標規定を遵守する限り、非本番環境での評価・テスト・複製・改変・再配布は組織規模を問わず無料です。自然人が個人端末・個人サーバーで個人開発・学習・研究・個人セルフホストのために利用する場合は雇用主の規模に関わらず永続的に無料です（組織による集中配備・共有および第三者向けホスティング/SaaS/ホワイトラベル商用提供を除く）。
- **小規模チームの本番利用:** 法人・関連会社および全インスタンスを**合算**し、アクティブユーザー **<= 5 名** **かつ** 組織総人員 **<= 50 名**の両方を満たす場合に限り、内部本番利用が追加利用許諾の無料対象となります。
- **追加利用許諾の対象外（商用ライセンス必須）:** 移行日前において上記上限を超える内部本番利用（例: `6/50` や `5/51`）、または人数を問わず（1 名でも）ホスティング・マネージド・マルチテナント SaaS やホワイトラベル商用提供の本番利用は追加利用許諾の対象外となり、`support@im.codes` での商用ライセンス取得が必要です。
- **移行日:** 各バージョンの公開から 4 年後（本リリースは `2030-11-26`）に [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) へ移行します。

© 2026 [IM.codes](https://im.codes)
