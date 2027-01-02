# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

📖 **[전체 온라인 사용 가이드 →](https://im.codes/guide/ko.html)**

**수십 개의 프로젝트, 작업, 기기, AI를 다루는 일은 숨 쉬는 것처럼 쉬워야 합니다.**

> AI 하나와 채팅하는 시대는 끝. AI 군단을 지휘하세요.<br>
> 하나의 워크벤치에서 모든 모델과 모든 머신을 당신의 지휘 아래에.<br>
> — IM.codes

IM.codes는 여러 머신에서 5–10개 프로젝트를 병렬로 운영하기 위한 **셀프 호스팅·소스 공개·개인 사용 완전 무료** **AI Agent IM** 워크벤치입니다. 또한 **100% 셀프 부트스트랩**(IM.codes 자체로 개발·테스트·배포)으로 운영됩니다. **코딩은 하나의 워크플로일 뿐입니다.** 서버 운영, Office 클라우드 문서(`DOCX`/`XLSX`/`PPTX`), 예약 작업, **`Remote Computer Use (RCU)`**가 모두 같은 루프에서 동작합니다. **중립·벤더 락인 제로:** 메모리, 규칙, 문서, 도구가 내 인프라에 남아 있어 AI 공급자를 **주유소 바꾸듯 원클릭으로 교체**할 수 있습니다. 미니 PC나 저렴한 VPS를 **24×7 AI 로봇**으로 만들고, 지구 어디에 있든 대상 기기에 **제어 노드**만 설치하면 **Remote Computer Use (RCU)**로 원격 제어할 수 있습니다. **네이티브 SDK 및 ACP 프로토콜 직결** 방식으로 18개 이상의 주요 AI 엔진([Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, CodeBuddy 등)를 자유롭게 조합하거나 교체할 수 있습니다.

> **안내:** 이 문서는 한국어 번역본입니다. **영문 README(`../README.md`)가 정본입니다.** 차이가 있는 경우 영문판이 우선합니다.

> **면책 조항:** 활발히 개발 중인 개인 소스 공개 프로젝트입니다. 보증이나 SLA가 없으며 안정성, 보안, 하위 호환성을 보장하지 않습니다. 사용에 따른 책임은 본인에게 있습니다.

## 실제 동작 보기

### 01 · 글로벌 태스크 모드 & 크로스 벤더 P0 감사 루프

채팅에서 목표를 한 줄로 말하면 메인 창이 작업을 분해하고 메모리 공유 서브 창을 병렬 실행합니다. 크로스 벤더 감사로 실제 P0 이슈를 잡아 자동 재작업하고, 모든 검증이 통과된 뒤에만 완료합니다.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/01-global-task-mode-auto-loop.gif"><img src="../landing/media/01-global-task-mode-auto-loop.gif" width="100%" alt="글로벌 태스크 모드 & 크로스 벤더 P0 감사 루프" /></a>
</p>

### 02 · 멀티 서버 7일 쿼터 자동 균형 분산

연결된 서버와 계정(한 머신의 여러 OS 사용자 포함)의 실시간 7일 쿼터를 자동 스캔하고, 승인된 토폴로지를 Project Identity에 기록해 가장 여유로운 호스트로 작업을 자동 분배합니다.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/02-multi-server-7d-quota-balance.gif"><img src="../landing/media/02-multi-server-7d-quota-balance.gif" width="100%" alt="멀티 서버 7일 쿼터 자동 균형 분산" /></a>
</p>

### 03 · 모바일 우선 컨트롤 센터: 대화·작업 → Remote Computer Use (RCU) → 4K 원격 데스크톱

자리를 완전히 비워도: (1) 모든 머신의 대화·작업을 한눈에 확인, (2) 어디서나 지시와 **Remote Computer Use (RCU)** 실행, (3) 실제 GUI가 필요할 때만 내장 무료 **4K 원격 데스크톱(`AIDesk`)**을 즉시 열 수 있습니다.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/03-phone-first-4k-rd-ocu.gif"><img src="../landing/media/03-phone-first-4k-rd-ocu.gif" width="100%" alt="모바일 우선 컨트롤 센터: 대화·작업, 지시·승인, 4K 원격 데스크톱" /></a>
</p>

## 왜 IM.codes인가: 매일 겪는 7가지 엔지니어링 페인 포인트 해결

매일 여러 저장소와 머신, AI 에이전트를 동시에 다루면 채팅 래퍼와 SSH 터미널은 금방 무너집니다. IM.codes는 코딩·운영·Office 문서·데스크톱 자동화를 아우르며 다음 7가지 문제를 한 워크벤치에서 해결합니다:

### 1. 병렬 프로젝트 5–10개가 뒤엉킨 터미널·채팅 창 30개로 폭발
**해결책:** 채팅에서 목표를 말하면 **메인 창(Brain)**이 맥락을 읽고 작업을 분해해 **실시간 메모리를 공유하는 1급 서브 창**(기억을 잃는 일회용 블랙박스 sub-agent가 아님)을 생성·재사용하여 병렬 개발과 감사를 진행합니다. **글로벌 태스크 모드**가 전 머신 실시간 진행 보드 역할을 하며, **크로스 서버 통합 워크벤치**로 **실행 중·막힘·완료를 한눈에 확인**할 수 있습니다. 드래그 탭, 네이티브 **Split View**, 동기화 고정 패널로 깔끔하게 유지하세요.

### 2. 단절된 메모리, 압축 건망증, 고통스러운 머신 간 인수인계
**해결책:** 최종 `assistant.text`만 구조화된 **문제 → 해결책** 메모리로 추출하고(로그 스팸 제외), 로컬 다국어 임베딩과 서버 `pgvector`로 자동 회상합니다. **메인/서브 창·프로젝트·서버·모델 공급자 간 자동 동기화**(선택적 클라우드 동기화 및 워크스페이스 공유 컨텍스트)와 **4계층 시스템급 영구 아이덴티티**(사용자 / 프로젝트 / 세션 / 페어 — 압축되거나 무시되지 않음, 프로젝트당 메인 창 1개 운영 권장), 압축보다 빠른 **`/handoff`**, **BYOK 원클릭 가져오기**, 채팅형 MCP 설치 및 `npx skills add`, **크로스 머신 채팅 기록 열람**, 메시지 고정으로 끊김 없이 인수인계합니다.

### 3. 고립된 서버와 에이전트, 불균형한 7일 쿼터
**해결책:** 로컬과 원격을 네이티브 통합: **`imcodes send`**는 **로컬 머신**의 임의 창으로 메시지를 보내며 `--callback` / `--callback-meta` / `--callback-doc`으로 외부 비동기 콜백을 지원합니다(`--reply`는 내부 관리 세션 전용). 서버 간 통신에는 **`collab_send`**를 사용합니다(서킷 브레이커 내장). **7일 쿼터 자동 분산**과 **Execution Pool 페일오버**가 18개 이상의 네이티브 SDK로 자동 분산하며(주유소 바꾸듯 공급자 즉시 교체, 락인 제로, 미니 PC/VPS에서 **Remote Computer Use (RCU)** 24×7 상시 실행), **머신 1대**에서도 여러 OS 사용자로 다른 계정에 로그인해 분산할 수 있습니다. **Script 세션**과 자율 **Cron**(`cron_create` / `cron_list` / `cron_update` / `cron_delete`, `cron_*_self`) 감독 하트비트로 작업을 걸고 편히 쉴 수 있습니다.

### 4. AI의 셀프 채점과 공유 테스트 머신 충돌
**해결책:** 플래그십 Brain이 목표를 의존성 브리프와 번호 체크리스트(`[ ][ ]`, `pair_create`, `pair_task_update`)로 분해하고, 격리된 **git worktree**에서 크로스 벤더 **`Executor × Auditor`** 페어가 테스트와 CI가 통과할 때까지 `PASS` / `REWORK`(`pair_verdict`)로 수렴합니다. **추천 편안한 조합:** 플래그십 Brain(**Antigravity** 또는 **Claude**) + 독립 감사 **Codex**(과도하게 보수적이라 막히면 Brain이 임시 교체 가능) — 목표를 말하고 커피 한 잔 하면 자동으로 수렴됩니다. **공유 리소스 락**(`pair_resource_claim`), 중소 작업은 **Pair**, 장기 대형 프로젝트는 **OpenSpec** 사양 주도 워크플로, 까다로운 문제는 멀티 모델 **Team** 원탁 토론(`audit` / `review` / `discuss` / `brainstorm`, `@@all(config)`) 및 **감독 실행**(`off` / `supervised` / `supervised_audit`)을 제공합니다.

### 5. 태평양 건너편에서도 여러 머신의 AI와 PC를 동시에 제어
**해결책:** **데스크톱의 모든 기능을 스마트폰에 그대로 — PC 없이도 완벽히 일할 수 있습니다:** **(1)** 모든 머신의 대화·작업을 한눈에 확인, **(2)** 음성/텍스트 지시 및 **iOS 잠금 화면 내리기 ‘권장 승인’**, **(3)** 필요할 때만 내장 무료 **4K 원격 데스크톱(`AIDesk` / `AIDesk.to`)**을 열어 터치·가상 마우스·**최대 16대** 데스크톱 월을 사용하세요. 데스크톱, 웹, iPad, **iPhone Duo / 폴더블**과 실시간 동기화되며 **Apple Watch**에서도 미읽음·알림·음성 지시가 가능합니다. NAT 뒤 머신은 경량 Rust `imcodes-edge`로 **제어 노드** 등록(공인 IP·VPN 불필요). `^` / `^^(nodeId)`로 `exec_remote`, 파일 전송, **[`Remote Computer Use (RCU)`](https://github.com/im4codes/remote-computer-use)** `computer_use_call`(**OS 네이티브 UI 트리 + 다단계 일괄 실행**; Leo의 [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use), MIT 기반), CDP 브라우저 자동화를 실행합니다(`NAT1–NAT3` 직결 P2P, `NAT4` 릴레이).

### 6. 자리 비우면 코드, Git Diff, `localhost` 미리보기를 볼 수 없음
**해결책:** 모바일·웹 **파일 브라우저 & Git 변경**이 트리 탐색, 업로드/다운로드, 인라인 이미지 라이트박스, 컬러 `+추가`/`-삭제` diff, 구문 강조, 안전한 HTML 미리보기, 5초 자동 새로고침을 제공합니다. **WebSocket 터널 `localhost` 실시간 미리보기**는 외부 터널 없이 HMR/핫 리로드를 지원하며, **TCP 포트 포워딩**(`port_forward_*`)과 **원클릭 전체 OTA 데몬 업그레이드**도 내장되어 있습니다.

### 7. 서버 IP 암기, 흩어진 런북, 안전한 팀 공유의 어려움
**해결책:** 소유자 전용 **프라이빗 호스트 별칭**을 `;` / `;;(name)`로 삽입(기기 간 동기화·대역 외 해석)해 IP를 외울 필요가 없습니다. 내장 **Cloud Docs + ONLYOFFICE / Collabora Online (WOPI) + DocBuilder**(`&` 피커, `cloud_docs` MCP)로 사양서·런북·AI Skills를 코드와 동일한 AI 루프 위에서 관리하고 DOCX/XLSX/PPTX/Markdown을 공동 편집·변환합니다. 팀 개발 PC, 제어 노드, 라이브 세션, Cloud Docs는 **`viewer` / `participant`** 역할과 원클릭 회수로 안전하게 공유하고, 프라이빗 그룹으로 개인/가족 기기를 격리합니다.

## 최신 업데이트 (v1.2 · 2027-01)

- **Mini-Apps 런타임 및 동기화 즐겨찾기 (진입: 우측 상단 `🌐` 로컬 웹 미리보기 → 즐겨찾기):** 동기화 북마크(`local_preview_bookmarks_manage`)와 Mini-App 카드는 화면 **우측 상단 `🌐`(로컬 웹 미리보기) 브라우저 버튼 → 「즐겨찾기」** 안에 있습니다. `127.0.0.1:18400–18999` Daemon 관리 Node.js 앱, 실시간 상태 점, 관리 드로어(개요/로그/AI Schema/시작·중지·재시작/백업 최대 4 MB/삭제), **상시 서버 원클릭 배포**(데이터 보존 + 자동 롤백, 제어 노드 제외), `imcodes apps` CLI, `mini_apps_manage` MCP 제공. **기본 AI 연동 지원 (별도 요청 불필요):** AI가 만드는 모든 Mini-App은 기본적으로 로컬 루프백 HTTP/JSON API와 `GET /api/schema`를 IM.codes 자체 AI에 자동 공개합니다(채팅에서 직접 제어). UI 내부에 중복된 임베디드 AI 채팅창이나 직접 LLM API 클라이언트를 넣지 않습니다. 설치된 Mini-App은 **LLM에 자동 인덱싱**되어 「**AI 가계부**」를 만들어 두면 이후 어떤 채팅에서든 *「점심 12,000원 기록해 줘」*라고 말해 `/api/schema` 기반으로 바로 기록할 수 있습니다.
- **OPC 2.0(1인 그룹) 및 자문단:** 최상위 **회장실**, 30초 마법사, 6개 업종 블루프린트, `org_units_manage`, **자문단**(`advisory_council_manage`, `general_3` / `lightweight_1`, 블라인드 투표), 시각 검수 게이트.
- **메모리 센터(4탭) 및 3계층 지식 마운트:** `memory_manage` 3계층 중요 메모리(합산 예산 25,000 Tokens / 상시 하한 4,000 Tokens), 비동기 4-in-1 압축 거버넌스, **15개 버전 신원 기록** 및 원클릭 복원, **클라우드 문서 3계층 지식 마운트**(무 LLM L0/L1 + L2 하이브리드 RAG).
- **개인 모바일 슈퍼 어시스턴트 및 Live Control:** Android 증분 SMS/알림 + OTP 보호, iOS 단축어 AppIntents, 역방향 동작(**iOS < 26** 알람 자동 폴백), 실시간 음성/영상 **Live Control**(barge-in, 카메라/화면 공유, WebRTC P2P DataChannel, PC 로컬 캡처).

## 기존 방식 vs IM.codes

| 비교 항목 | 기존 멀티 윈도우 AI | IM.codes |
|---|---|---|
| **창 혼잡도** | 30+ 탭과 채팅이 흩어져 막힌 곳 파악 불가 | 통합 워크벤치 + 전 머신 **글로벌 태스크 모드** 라이브 보드 |
| **업무 범위** | 코딩 전용 채팅 래퍼 | 단일 루프로 **코딩·운영·Office 문서(DOCX/XLSX/PPTX)·Cron·데스크톱 자동화** |
| **서브 에이전트** | 기억 상실 일회용 블랙박스 | 메인 창이 생성/재사용하는 **메모리 공유 1급 서브 창** + 4계층 아이덴티티 |
| **쿼터·장애** | 한 계정 소진 시 멈춤, 다른 머신은 유휴 | **7일 쿼터 자동 분산** (한 머신의 여러 OS 사용자 포함) |
| **품질·감사** | AI 셀프 채점으로 버그 유입 | 크로스 벤더 **`Executor × Auditor`** P0 루프(Antigravity/Claude + Codex) |
| **외근·이동 중** | 책상에 묶이거나 VPN·유료 원격툴 씨름 | **모바일 우선**: (1) 대화·작업 → (2) 지시·승인 → (3) 무료 **4K 원격(`AIDesk`)** + **Remote Computer Use (RCU)** + Apple Watch |

## 스크린샷

### 데스크톱

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="../landing/imcodes-sidebar.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="../landing/imcodes0.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="../landing/imcodes1.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="../landing/imcodes2.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="../landing/imcodes-nodes.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="../landing/imcodes-clouddocs.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="../landing/imcodes3.png" width="49%" /></a>
</p>

### iPad / 태블릿

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad2.png"><img src="../landing/imcodes-ipad2.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad3.png"><img src="../landing/imcodes-ipad3.png" width="48%" /></a>
</p>

### iPhone Duo / 폴더블

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo1.png"><img src="../landing/imcodes-duo1.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo2.png"><img src="../landing/imcodes-duo2.png" width="48%" /></a>
</p>

### 모바일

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

손목에서 세션 모니터링, 읽지 않은 수, 푸시 알림, 빠른 음성 답장을 지원합니다.

## 다운로드

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS, iPadOS & Apple Watch:** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424)
- **웹 앱:** [app.im.codes](https://app.im.codes)
- **Android(최신 · R2 CDN):** [APK (Google Play)](https://im.codes/api/downloads/latest/android-with-fcm) · [APK (No Google)](https://im.codes/api/downloads/latest/android-without-fcm)
- **데스크톱 설치 파일(최신 · R2 CDN):** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **이전 릴리스:** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## 설치

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## 빠른 시작

> `app.im.codes`를 바로 사용할 수 있으며, 언제든 자신의 서버에 셀프 호스팅할 수도 있습니다.

1. **데스크톱 PC(macOS / Windows / Linux):** **데스크톱 앱**을 설치해 로그인하면 CLI 명령 없이 로컬 머신이 자동 바인딩됩니다.
2. **헤드리스 Linux 서버:** CLI 설치 후 다음을 실행하세요:

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

머신을 연결하고 데몬을 시스템 서비스로 등록해 웹/모바일 대시보드에 나타납니다. 자세한 내용은 [사용 가이드](https://im.codes/guide/ko.html)를 확인하세요.

## 셀프 호스팅

### 원클릭 설정

Docker와 DNS가 연결된 도메인만 있으면 한 대에서 서버+데몬을 배포합니다.

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

PostgreSQL + 서버 + Caddy(자동 HTTPS) 기동, 관리자 계정 생성, 로컬 데몬 바인딩을 한 번에 완료합니다. 추가 머신은 아래와 같이 연결합니다:

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
imcodes bind https://imc.example.com/bind/<api-key>
```

### 수동 설정

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # 랜덤 시크릿 .env 생성 및 관리자 비밀번호 출력
docker compose up -d
```

생성된 `docker-compose.yml`은 기본으로 `pgvector/pgvector:pg18`을 사용합니다. `https://your-domain`에 `admin`으로 로그인한 뒤 `imcodes bind`로 개발 머신을 연결하세요.

## Windows

Windows는 WSL 없이 네이티브로 지원됩니다. 18개 이상의 주요 AI 엔진에 네이티브 SDK 및 ACP 프로토콜로 바로 연결됩니다.

### 설치 및 바인딩 (Windows)

```powershell
irm https://im.codes/install.ps1 | iex
# fallback: npm install -g imcodes
imcodes bind https://app.im.codes/bind/<api-key>
```

### 업그레이드 (Windows)

```cmd
imcodes upgrade
```

웹 대시보드에서 원격 업그레이드도 가능합니다.

### 문제 해결 (Windows)

자동 업그레이드 후 데몬이 멈추면 시작 체인을 다시 생성하세요:

```cmd
imcodes repair-watchdog
```

`imcodes` 명령을 찾을 수 없다면 npm 전역 경로를 PATH에 추가하세요:

```cmd
npm prefix -g
setx PATH "<npm-prefix-path>;%PATH%"
```

새 터미널 창을 열어 확인하고, 오류 로그는 `%USERPROFILE%\.imcodes\watchdog.log`에서 볼 수 있습니다.

## 아키텍처 및 자동화 레퍼런스

```
사용자 (브라우저 / 데스크톱 / 모바일 / Apple Watch)
        ↓ WebSocket
Server (셀프 호스팅 + pgvector + Cloud Docs)
        ↓ WebSocket
Daemon (개발 머신)  |  imcodes-edge (NAT 뒤 제어 노드 / 선택형 AIKVMbox)
        ↓ 네이티브 SDK / ACP 프로토콜 / 관리형 MCP
AI 에이전트 (Claude Code / Codex / Antigravity CLI / Qwen / Cursor / Copilot / OpenCode 등)
        ↔ imcodes send / collab_send (에이전트 간 및 서버 간 통신)
```

- **데몬 및 엣지:** 개발 머신의 경량 Node.js 데몬은 **네이티브 SDK 및 ACP 프로토콜**로 18개 이상의 주요 AI 엔진(Claude Code SDK, Codex SDK, Antigravity CLI `agy-sdk`, Qwen, Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, CodeBuddy)에 바로 연결됩니다. NAT 뒤 머신은 `imcodes-edge`로 구동되며 모든 데이터는 내 인프라에 남습니다.
- **관리형 MCP 도구 표면:** 런타임에 세션·프로젝트·사용자·서버 ID에 바인딩되는 stdio MCP를 제공합니다(에이전트 위조 불가). 도구군은 **Memory**(`search_memory`, `list_memory_summaries`, `get_memory_sources`, `save_observation`, `save_preference`), **Task Pairs & Pool**(`pair_create`, `pair_dispatch`, `pair_verdict`, `pair_close`, `pair_task_update`, `pair_resource_claim`, `execution_pool_get` / `execution_pool_set`), **제어 노드 & Computer Use**(`list_machines`, `exec_remote`, `send_file_to_machine`, `fetch_file_from_machine`, `computer_use_docs`, `computer_use_call`), **Cloud Docs**(`cloud_docs`), **메시징**(`send_list_targets`, `send_im_message` / `collab_send`), **Cron**(`cron_create`, `cron_list`, `cron_update`, `cron_delete`, `cron_*_self`), **별칭/고정**(`resolve_alias`, `save_alias`, 고정, 음성 핫워드), **Capabilities**(`capability_*`), **P2P / 포트 포워딩**(`p2p_*`, `port_forward_*`, `local_preview_bookmarks_manage`, `mini_apps_manage`, `org_units_manage`, `advisory_council_manage`, `memory_manage`, `mobile_action_trigger`, `mobile_calendar_manage`, `mobile_alarm_manage`)입니다.
- **로컬 자동화(`imcodes send`):** `imcodes send`는 **로컬 머신**의 임의 창으로 직접 전송합니다(서버 간은 `collab_send`). 깊이·빈도·브로드캐스트 회로 차단기가 내장되어 로그·웹훅·운영 스크립트·챗봇·CI 알림을 에이전트에 연결합니다(`@` 파일, `@@` Team 토론, `@@all(config)` / `@@all+`, `;` 별칭, `^` 제어 노드, `&` Cloud Docs).

```bash
# 내부 관리 세션 간(--reply는 IMCODES_SESSION 필요)
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"

# 외부 시스템(GitHub PR/Issue, CI 알림, 챗봇) 비동기 웹훅 콜백
imcodes send "Claude" "CI failed on main — check /tmp/ci.log and fix" \
  --callback https://hooks.example.com/imcodes-result \
  --callback-meta '{"pr":42,"repo":"app"}' \
  --callback-doc @/etc/imcodes/ci-callback-api.md
```

> **팁:** `--reply`는 내부 관리 세션 전용입니다. 외부 콜백에는 `--callback <url>`, `--callback-meta <json>`, `--callback-doc <텍스트 또는 @파일>`을 사용하세요. 자주 쓰는 콜백 API 문서는 세션 아이덴티티 파일에 저장하면 프롬프트 캐시로 토큰을 절약할 수 있습니다.

```python
# monitor.py — script 세션에서 로그를 감시해 오류 시 에이전트 호출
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

### 다국어 지원

English, 简体中文, 繁體中文, Español, Русский, 日本語, 한국어 7개 언어를 지원합니다. 사이드바 하단에서 언제든 전환할 수 있습니다.

### IM.codes가 아닌 것

- 또 다른 AI IDE가 아닙니다
- 단순 채팅 래퍼가 아닙니다
- 단순 원격 터미널 클라이언트가 아닙니다
- Claude Code, Codex, Antigravity CLI, Qwen을 대체하지 않습니다
- 그 위에서 동작하는 메시징·메모리·리뷰·제어 레이어입니다

## 선택형 하드웨어 확장: AIKVM (약 $15 AIKVMbox)

전원이 꺼졌거나 OS 장애·BIOS 재설치가 필요해 소프트웨어 에이전트가 닿지 못할 때는 약 $15 **AIKVMbox**(참고 DIY: 중고 OneCloud Amlogic S805 + MS2109 HDMI 캡처)를 **선택형 하드웨어 확장**으로 `imcodes-edge`에 연결해 BIOS 레벨 AI·사람 겸용 IP-KVM으로 활용할 수 있습니다(**Powered by IM.codes**). 공식 사이트: [AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · 저장소: [im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk) · [im4codes/remote-computer-use](https://github.com/im4codes/remote-computer-use).

- **WebRTC P2P/TURN & 최대 60Hz 캡처:** `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1` 지원, 영상·입력 HTTP/WS 중계 제로 및 MJPEG 자동 폴백/복구. 캡처 카드는 최대 **60Hz**(`1080p`/`720p`): P2P 직결 FPS 제한 없음, TURN 릴레이는 `relayBitrateCapBps`로 적응 제어.
- **USB OTG HID, Virtual Media (MSD) & ATX:** USB OTG HID / CH9329 키보드·마우스, ISO 업로드/URL 마운트, `/dev/gpiochipN` ATX 전원 제어(One-KVM SQLite 호환), **7단계 하드웨어 시리얼 자동 명명**.
- **무드라이버 AI 브리지 & 크로스 OS 키맵:** `crates/imcodes-aikvm-bridge/`가 CDC-ACM 시리얼로 UI 트리 조회 및 IME 우회 `OP_TYPE_TEXT`(HID 폴백)를 제공하며 대상 OS 자동 감지·기기별 키맵 기억(`macOS ↔ Windows/macOS/Linux`) 지원. USB 시리얼 브리지 지원 Windows 대상에서는 단일 청크 붙여넣기가 대상 클립보드에 자동 기록 후 `Ctrl+V`를 전송합니다(다중 청크·필드 생략 구버전 요청 제외). 미지원 시 시리얼 입력 또는 **순수 HID 유니코드/중국어 입력**으로 자동 폴백됩니다.
- **운영 편의:** 첫 부팅 비밀번호 마법사 스킵 후 root shell 직행, 1줄 고정 상태 바, One-KVM v2 / PiKVM `kvmd` / NanoKVM / JetKVM 호환, `scripts/aikvm-lan-provision.mjs` 지원.

### 한눈에 보기 (`AIKVMbox`)

| 항목 | 핵심 사양 |
|---|---|
| **해상도 & 프레임레이트** | **`1080p · Up to 60 FPS`** — WebRTC P2P 직결 FPS 제한 없음, 릴레이 대역폭 적응 |
| **비디오 스트리밍** | **`Hardware H.264`** — 저지연 스트리밍, MJPEG 자동 폴백·복구 |
| **참고 하드웨어** | **`~$15 AIKVMbox`** — BIOS 제어, 가상 ISO, ATX 전원, USB HID |
| **바이너리 크기** | **`7.5 MB`** — 단일 정적 파일, 시스템 의존성 제로 |

*참고: 캡처 카드는 최대 **60Hz**(`1080p`/`720p`)를 지원하며 실제 프레임레이트는 하드웨어(ARMv7 / ARM64 / x86)에 따라 다릅니다.*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="AIKVMbox 1920x1080 H.264 V4L2 M2M 제어 화면" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="Virtual Media MSD ISO 마운트 UI" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="AIKVM 토폴로지 다이어그램" /></a>
</p>

### 참고 하드웨어 BOM (총 약 $15, 중고 기준)

| 부품 | 사양 / 역할 | 예상 비용 |
|---|---|---|
| OneCloud (玩客云) | Amlogic S805 · 1GB RAM · 8GB eMMC · GbE | ~$4–8 (¥20–50) |
| MS2109 HDMI→USB | 1080p HDMI 비디오 캡처 동글 | ~$5–6 (¥30–40) |
| 케이블 & ATX (선택) | USB-A OTG, HDMI, LAN, 선택형 GPIO ATX | ~$3–5 |

### 오픈소스 KVM 참고 프로젝트 및 라이선스 준수

| 프로젝트 | Stars | 라이선스 | 역할 |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | OneCloud IP-KVM 기준점 (`docs.one-kvm.cn`) |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | Raspberry Pi IP-KVM (`kvmd`, `pikvm.org`) |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | 저가형 RISC-V SG2002 IP-KVM (`wiki.sipeed.com/nanokvm`) |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | Go + WebRTC H.264 IP-KVM (`jetkvm.com`) |

> **라이선스 준수:** IM.codes는 **BSL 1.1**입니다. 위 프로젝트는 생태계 존중, 비교, 프로토콜 상호운용성 설명 목적으로만 나열되며 **GPL/AGPL 소스코드를 단 한 줄도 복사하지 않았습니다**.

## 요구 사항

- macOS, Linux 또는 Windows (WSL 불필요: `irm https://im.codes/install.ps1 | iex`, 대체 `npm install -g imcodes`)
- Node.js >= 22
- **네이티브 SDK 및 ACP 프로토콜 직결**로 18개 이상의 주요 AI 엔진을 바로 사용합니다.
- 최소 1개 AI 에이전트: [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, 또는 CodeBuddy

## 프로젝트 소개

개인 프로젝트이며 100% IM.codes 자체로 셀프 부트스트랩되고 있습니다. 초기에는 [Claude Code](https://github.com/anthropics/claude-code)로 시작했지만, 지금은 전적으로 Antigravity와 [Codex](https://github.com/openai/codex)로 개발하고 배포합니다. 잘 가, Claude — 다시는 보지 말자.

## 면책 조항

IM.codes는 독립적인 소스 공개(source-available) 프로젝트이며 Anthropic, OpenAI, Google, Alibaba 또는 본문에 언급된 어떤 회사와도 제휴, 보증 또는 후원 관계가 없습니다. 모든 제품명과 상표는 각 소유자의 자산입니다.

## 라이선스

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [상용 라이선스 안내](../COMMERCIAL-LICENSE.md) | [서드파티 고지](../THIRD_PARTY_NOTICES.md)

- **비프로덕션 및 개인 프로덕션 사용:** 저작권·라이선스 고지 및 상표 조항을 유지하면 조직 규모와 무관하게 평가·테스트·개발·복제·수정·적합 재배포가 무료입니다. 자연인이 개인 기기/서버에서 개인 개발·학습·연구·개인 셀프 호스팅에 사용하는 경우(조직 중앙 배포·팀 공유 및 제3자 호스팅/SaaS/화이트라벨 상업 서비스 제외)는 고용주 규모와 무관하게 영구 무료입니다.
- **소규모 팀 내부 프로덕션 사용:** 법인, 모든 계열사/자회사 및 모든 배포 인스턴스를 **합산**하여 활성 사용자/시트 **<= 5명** **및** 전체 조직 인원 **<= 50명**을 동시에 만족하는 경우에만 추가 사용 허락으로 무료입니다.
- **추가 사용 허락 범위 외(상용 라이선스 필요):** 전환일 이전 두 기준 중 하나라도 초과하는 내부 프로덕션 사용(예: `6/50`, `5/51`) 또는 제3자 호스팅·멀티테넌트 SaaS·화이트라벨 재판매(1명이라도 제외)는 대상이 아니며 `support@im.codes`에서 상용 라이선스를 받아야 합니다.
- **전환일:** 각 버전 공개 후 4년 뒤(본 릴리스는 `2030-11-26`) [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)으로 전환됩니다.
- **이전 릴리스:** Business Source License 1.1 채택 이전에 공개된 IM.codes 버전은 해당 이전 커밋에 대해 계속 MIT 라이선스가 적용됩니다.

© 2026 [IM.codes](https://im.codes)
