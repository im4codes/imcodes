# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

**셀프 호스팅 · 소스 공개 · 벤더 종속 없는 AI Force 워크벤치: 크로스 벤더 Task Pairs & Execution Pool, NAT 뒤 제어 노드 & Computer Use, 내장 4K 원격 데스크톱, Cloud Docs + ONLYOFFICE, 실시간 팀 협업.**

> 단 하나의 AI와 대화하지 마세요. AI Force를 지휘하세요.<br>
> 하나의 워크벤치에서 모든 모델과 머신을 지휘합니다.<br>
> — IM.codes

IM.codes는 AI 에이전트, 원격 머신, 팀 문서를 하나의 실시간 워크벤치로 통합합니다. **셀프 호스팅, 소스 공개([BSL 1.1](#라이선스)), 벤더 종속 없음** — 메모리, 코드, 문서, 도구는 모두 내 인프라에 남으며 어떤 AI 모델이나 공급자([Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [OpenClaw](https://openclaw.com), [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, CodeBuddy 등)든 자유롭게 전환할 수 있습니다.

> 이 문서는 번역본입니다. **기준 문서는 영어 README(`../README.md`)입니다.** 차이가 있으면 영어판을 우선합니다.

## 핵심 기능 한눈에 보기

| 핵심 축 | 제공 가치 |
|---|---|
| **Task Pairs & 크로스 벤더 Execution Pool (`Pair`)** | 플래그십 Brain이 요구사항을 의존 Brief와 체크리스트로 분해하고 네이티브 Split View에서 격리된 `Executor × Auditor` 페어를 배치합니다. 단일 모델의 맹점을 보완하고 공급자 간 사용량을 분산하며 한도 도달 시 실행 풀 설정에 따라 전환해 구조화된 `PASS` / `REWORK`로 수렴합니다. |
| **제어 노드 & AI Computer Use (`OCU`)** | 공인 IP, VPN, 포트 포워딩 없이 NAT 뒤 Linux / Windows / macOS 머신을 AI 조작 노드로 연결합니다. 범위 지정 `exec_remote`, 직접/릴레이 파일 전송, `computer_use_call` 기반 GUI·CDP 브라우저 자동화(`^^(nodeId)`)를 지원합니다. |
| **내장 4K 원격 데스크톱(`AIDesk`) × `AIKVM`** | 별도 추가 요금 없이 기본 내장됩니다. 최대 **16**대 멀티 호스트 Desktop Wall과 **AIKVM(약 $15 AIKVMbox)** 연동으로 BIOS→OS 전 계층 제어를 지원합니다. |
| **AIKVM (약 $15 AIKVMbox IP-KVM)** | 약 $15 **AIKVMbox**(레퍼런스 하드웨어: 중고 OneCloud + MS2109) 위에서 `imcodes-edge`로 제어하는 BIOS 수준 AI·사람 IP-KVM: `V4L2 M2M` H.264 + MJPEG 폴백, Virtual Media (MSD), ATX GPIO, 드라이버리스 CDC-ACM `imcodes-aikvm-bridge`, 멀티 백엔드 호환. 공식 사이트: [AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · 저장소: [aikvm](https://github.com/im4codes/aikvm) · [aidesk](https://github.com/im4codes/aidesk). |
| **Cloud Docs & 협업 편집 (`ONLYOFFICE`)** | ONLYOFFICE와 DocBuilder를 통합한 Cloud Docs를 내장합니다. 사양서, 런북, AI Skills를 보관하고 `&` 피커로 채팅에 즉시 주입하며 DOCX/XLSX/PPTX/Markdown을 공동 편집·변환·공유합니다. |
| **실시간 팀 협업 및 접근 제어** | 팀 개발 PC, 제어 노드, 라이브 세션/서브 세션, Cloud Docs에서 사용자·그룹 단위로 실시간 협업(`viewer` 또는 `participant`)하고 원클릭으로 회수합니다. 프라이빗 그룹으로 개인·가정용 머신을 깔끔하게 격리합니다. |
| **3화면 연동 & iPhone Duo** | 데스크톱, 태블릿, **iPhone Duo / 폴더블 듀얼 스크린**, 모바일, Apple Watch 간 탭과 패널이 매끄럽게 동기화됩니다. |

## 스크린샷

### 데스크톱

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="../landing/imcodes-sidebar.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="../landing/imcodes0.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="../landing/imcodes1.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="../landing/imcodes2.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="../landing/imcodes-nodes.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="../landing/imcodes-clouddocs.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="../landing/imcodes3.png" width="24%" /></a>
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

Apple Watch에서는 세션 빠른 확인, 읽지 않음 개수, 푸시 알림, 빠른 답장을 지원합니다.

## Task Pairs & 크로스 벤더 Execution Pool

단일 채팅 창에서 하나의 모델에 의존하지 않고, 체계적인 엔지니어링 팀처럼 여러 AI 모델을 지휘합니다.

- **Brain 분해 및 의존성 관리.** 플래그십 Brain이 요구사항을 의존 Brief와 번호 매겨진 체크리스트(`pair_create`, `pair_task_update`)로 분해해 격리된 worktree 또는 작업 디렉터리에서 실행합니다.
- **크로스 벤더 Execution Pool.** Claude Code, Codex, Antigravity CLI, Qwen 등의 플래그십·보조 티어를 혼합해 단일 모델의 맹점을 보완하고 공급자 간 사용량을 분산하며 한도 도달 시 설정된 Execution Pool 구성에 따라 전환합니다.
- **네이티브 Split View(`Executor × Auditor`).** 구현과 독립 감사를 나란히 보며 실시간 체크리스트 갱신과 구조화된 `PASS` / `REWORK`로 수렴합니다.
- **Global Task Mode & 무종속.** 서버를 넘나드는 다단계 파이프라인을 조율하고 모델과 공급자를 자유롭게 교체하세요.

## 제어 노드 & 내장 4K 원격 데스크톱 (`AIDesk` × `AIKVM`)

공인 IP, VPN, 포트 포워딩 없이 NAT 뒤 Linux / Windows / macOS를 AI 제어 노드이자 사람용 원격 데스크톱으로 연결합니다. **AIDesk**(OS 수준 4K)와 바로 아래 **AIKVM**(BIOS 수준 `~$15 AIKVMbox`)을 함께 사용하면 BIOS 복구부터 데스크톱 제어까지 모두 커버합니다.

- **하나의 AI Force, 여러 머신.** 대화에서 `^`(또는 `^^(nodeId)`)로 대상 머신을 지정해 `exec_remote` 명령, 파일 전송, `computer_use_call` + [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use)(Leo, MIT) 기반 GUI·CDP 브라우저 자동화를 실행합니다.
- **내장 4K 원격 데스크톱.** 브라우저나 휴대폰에서 Windows / macOS / Linux 데스크톱을 4K로 바로 제어합니다.
- **멀티 호스트 Desktop Wall (최대 16대).** 최대 16대 호스트를 한 화면에서 동시 모니터링·전환할 수 있으며(스크린샷은 4분할 예시) 최종 제어권은 항상 사람이 가집니다.
- **독립 자격 증명 & 즉시 철회.** 노드별 독립 자격 증명으로 일반 세션 목록과 분리되며 클릭 한 번으로 권한을 철회할 수 있습니다.

## AIKVM — BIOS 수준 IP-KVM (약 $15 AIKVMbox)

약 $15 **AIKVMbox**(레퍼런스 하드웨어: 중고 Amlogic S805 + MS2109 HDMI 캡처 동글)를 `imcodes-edge`가 관리하는 BIOS 수준 AI·사람 IP-KVM 노드로 전환하세요(**Powered by IM.codes**). 공식 사이트: [AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · 저장소: [im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk).

- **WebRTC P2P/TURN 및 최대 60Hz 캡처:** `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1`을 선언하고 HTTP/WS 영상·입력 릴레이 없이 표준 화질 메뉴·FPS 설정·`relayBitrateCapBps` 대역폭 제어를 재사용합니다(MJPEG 자동 폴백 포함). 캡처 카드는 최대 **60Hz**(`1080p`/`720p`) 네이티브 지원(직결 P2P는 인위적 FPS 제한 없음, 릴레이는 대역폭 제어).
- **USB OTG HID, 가상 미디어(MSD) & ATX:** USB OTG HID / CH9329 키보드·마우스, 이미지 업로드/원격 URL 마운트, 네이티브 `/dev/gpiochipN` ATX 전원 제어 + 기존 One-KVM SQLite 자동 호환, **7단계 하드웨어 시리얼 자동 명명**으로 여러 `AIKVMbox` 구분.
- **드라이버리스 AI 브리지 & 크로스 OS 키맵:** `crates/imcodes-aikvm-bridge/`가 Windows CDC-ACM 시리얼로 UI 트리 수집과 IME 우회 `OP_TYPE_TEXT`를 제공(미연결 시 USB HID 자동 폴백), OS 자동 감지/기기별 저장으로 `macOS ↔ Windows/macOS/Linux` 키맵 정렬.
- **운영 & 콘솔 개선:** 첫 부팅 비밀번호 마법사를 건너뛰고 바로 root 셸로 진입(Armbian 훅 읽기 전용 감지), 영상 높이를 유지하는 고정 1줄 상태바, One-KVM v2 / PiKVM(`kvmd`) / NanoKVM / JetKVM 호환 및 `scripts/aikvm-lan-provision.mjs`.

### 핵심 요약 (`AIKVMbox`)

| 항목 | 특징 |
|---|---|
| **해상도 및 프레임레이트** | **`1080p · 최대 60 FPS`** — WebRTC P2P 직결은 인위적 FPS 제한 없음, 릴레이는 대역폭 기반 제어 |
| **비디오 스트리밍** | **`하드웨어 H.264`** — 저지연 부드러운 화면, 장애 시 MJPEG 자동 폴백 및 복구 |
| **레퍼런스 하드웨어** | **`약 $15 AIKVMbox`** — BIOS 수준 제어, 가상 ISO, ATX 전원 및 USB HID |
| **바이너리 크기** | **`7.5 MB`** — 단일 정적 파일, 시스템 의존성 제로, 플러그 앤 플레이 |

*참고: 캡처 카드는 네이티브 최대 **60Hz**(`1080p`/`720p`)를 지원하며 실제 프레임레이트는 하드웨어 성능에 따라 달라집니다(ARMv7 / ARM64 / x86).*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="AIKVMbox 1920x1080 H.264 V4L2 M2M 제어 화면" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="Virtual Media MSD 인터페이스" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="AIKVM 토폴로지" /></a>
</p>

### 참고 하드웨어 구성(총 약 $15, 중고 기준)

| 구성품 | 사양 / 역할 | 예상 비용 |
|---|---|---|
| OneCloud | Amlogic S805 · 1GB RAM · 8GB eMMC · GbE | 약 $4–8 |
| MS2109 HDMI→USB | 1080p HDMI 캡처 동글 | 약 $5–6 |
| 케이블 & ATX(선택) | USB OTG 수-수, HDMI, 랜선, 선택형 GPIO ATX | 약 $3–5 |

### 오픈소스 KVM 참고 및 라이선스 안내

| 프로젝트 | Stars | 라이선스 | 역할 |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | OneCloud IP-KVM 레퍼런스(`docs.one-kvm.cn`) |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | Raspberry Pi IP-KVM 생태계(`kvmd`, `pikvm.org`) |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | 저가형 RISC-V SG2002 IP-KVM(`wiki.sipeed.com/nanokvm`) |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | Go + WebRTC H.264 IP-KVM(`jetkvm.com`) |

> **라이선스 준수:** IM.codes는 **BSL 1.1** 라이선스입니다. 위 프로젝트는 생태계 참고, 비교 및 프로토콜 상호운용성 목적으로만 언급되며 **GPL/AGPL 소스코드는 전혀 복사되지 않았습니다**.

## Cloud Docs & 협업 편집

ONLYOFFICE와 DocBuilder가 내장된 Cloud Docs로 사양서, 런북, 아키텍처 문서, AI Skills를 코드와 함께 관리하세요.

- **`&` 피커로 채팅 즉시 주입.** `&`를 입력해 문서를 첨부하거나 `cloud_docs` MCP 도구로 조회·생성·편집·변환·공유를 수행합니다.
- **ONLYOFFICE + DocBuilder.** DOCX / XLSX / PPTX / Markdown의 공동 편집과 포맷 변환을 지원합니다.

## 실시간 팀 협업 (PC · 서버 · 데스크톱)

원격 데스크톱이나 페어 프로그래밍처럼 팀 개발 PC, 제어 노드, 라이브 세션, 서브 세션, Cloud Docs에서 사용자 또는 그룹 단위로 실시간 협업하고, `viewer` / `participant` 역할로 권한을 제어하며 원클릭으로 철회할 수 있습니다. 프라이빗 그룹으로 개인·가정용 머신을 안전하게 분리합니다.

## 다운로드

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS · iPadOS · Apple Watch:** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424) (세션 목록, 읽지 않음 수, 손목에서 빠른 답장)
- **웹 앱:** [app.im.codes](https://app.im.codes)
- **Android (최신 버전 · R2 CDN):** [APK (Google Play)](https://im.codes/api/downloads/latest/android-with-fcm) · [APK (Google 미포함)](https://im.codes/api/downloads/latest/android-without-fcm)
- **데스크톱 설치 프로그램 (최신 버전 · R2 CDN):** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **이전 릴리스:** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## 왜 필요한가

자리를 비우면 대부분의 coding-agent workflow가 끊깁니다. agent는 터미널에서 계속 실행되지만, 이어서 작업하려면 SSH, `tmux attach`, 원격 데스크톱 등이 필요합니다.

그것은 문제의 절반일 뿐입니다. 복잡한 coding-agent 작업에는 더 안정적인 판단도 필요합니다. 단일 모델은 익숙한 패턴에 갇히거나 문제를 놓치고, 어려운 작업에서 출력이 불안정해질 수 있습니다. provider를 바꾸면 새로운 관점은 얻을 수 있지만, 공유 컨텍스트가 없으면 흐름과 프로젝트 메모리도 잃기 쉽습니다.

[IM.codes](https://im.codes)는 이 두 가지 요구를 함께 다룹니다. 그런 session을 모바일과 웹에서 계속 다룰 수 있게 하며, 터미널을 열고, 파일과 Git 변경을 보고, 다른 기기에서 localhost를 미리보고, 작업 완료 알림을 받고, 다른 사람을 같은 session이나 server에 초대하며, 여러 agent를 계속 움직일 수 있습니다. 또한 아래의 "Shared Agent Context와 메모리"와 "크로스 모델 감사와 Team 토론"을 연결합니다. 지속적인 recall은 완료된 작업의 요약 메모리에서 오고, Team 토론은 코드가 반영되기 전의 구조화된 크로스 모델 리뷰입니다. 출력을 완벽하게 만들지는 않지만 단일 모델의 맹점을 줄이고, 복잡한 작업이 더 많은 리뷰 속에서 수렴하기 쉽게 합니다.

이것은 또 다른 AI IDE도 아니고 단순 원격 터미널도 아닙니다. 터미널 기반 coding agent 위에 놓이는 메시징, 메모리, 리뷰 레이어입니다.

## OpenSpec Auto Deliver

OpenSpec 기반 변경에서 Auto Deliver는 change folder를 end-to-end 감독형 delivery run으로 바꿉니다: proposal/spec review, 구현, 검증, Team audit, 자동 모듈 채점, rework gate, 보이는 최종 handoff까지 처리합니다.

- **원클릭 change pipeline.** transport-backed coding session에서 시작합니다. IM.codes는 owning session을 해석하고, 충돌 실행을 막기 위해 Team lane을 잠그고, `tasks.md`를 읽고, UI에 live run projection을 유지합니다.
- **구현 전 spec audit.** 선택적 proposal/spec audit-repair는 일반 Team flow(기본 `audit>review>plan`)를 사용하며 chat summary가 아니라 authoritative JSON을 읽습니다.
- **Task-driven 구현 루프.** daemon은 같은 session에 focused implementation prompt를 보내고, 해당 OpenSpec change만 다루며, checked/unchecked tasks를 추적하고, project manifests에서 발견한 안전한 validation command 후보를 표시합니다.
- **자동 모듈 채점.** 각 audit은 `spec`, `tasks`, `implementation`, `tests`, `risk`에 대한 structured scores를 만들고, evidence와 summary는 run details에 표시됩니다.
- **구현 audit과 rework gate.** 점수가 포함된 final verdict — `PASS`, `REWORK`, `BLOCKED` — 가 pass, 제한 내 repair, 또는 human decision 필요 여부를 결정합니다.
- **Fail-closed와 사람의 최종 통제.** 잘못된 audit output, 시간/횟수 제한, manual interference, 호환되지 않는 Team state, 읽을 수 없는 tasks에서는 human input을 요청합니다. code를 stage, commit, push하지 않습니다.

## 협업 코딩

현재 탭, sub-session, 또는 팀 개발 서버에서 다른 팀원과 실시간으로 협업할 수 있습니다. `viewer`는 read-only review에, `participant`는 허용된 covered session에서 페어 프로그래밍과 prompt 전송에 사용합니다. 협업 메시지에는 actor label이 붙고 access는 UI에서 낮추거나 회수할 수 있습니다.

## Shared Agent Context와 메모리

IM.codes는 완료된 에이전트 작업을 계속 재사용 가능한 메모리로 축적하고, 그 컨텍스트를 이후 세션에 다시 주입합니다.

- **저장되는 것은 문제 → 해결 요약이지 로그 잡음이 아닙니다.** 메모리화되는 것은 최종 `assistant.text` 뿐이며, 스트리밍 delta, tool call, tool result, 중간 잡음은 제외됩니다.
- **개인 메모리는 선택적으로 클라우드 동기화할 수 있습니다.** 원본과 처리된 메모리는 항상 로컬에 남고, 처리된 요약만 사용자 단위 클라우드 풀에 동기화해 여러 기기에서 공유할 수 있습니다.
- **Enterprise Shared Context는 검색하고 확인할 수 있습니다.** 팀은 지식을 workspace / project 범위에 게시하고 UI에서 검색과 통계를 볼 수 있으므로, 보이지 않는 prompt 문자열로만 남지 않습니다. 이 부분은 아직 계속 개발 중이며 완전한 프로덕션 테스트는 끝나지 않았습니다.
- **다국어 리콜.** 로컬 의미 검색과 pgvector 기반 서버 리콜이 다국어 embedding을 사용하므로 한국어, 영어, 중국어, 일본어, 스페인어, 러시아어 사이에서도 관련 수정 이력을 찾을 수 있습니다.
- **메시지 전송 시와 세션 시작 시 자동 주입.** 관련 기록은 전송 전과 시작 시점 모두에서 자동 주입되며, timeline 카드에 주입 이유, 관련성 점수, 재사용 횟수, 마지막 사용 시각까지 표시됩니다.
- **사용자가 보고 제어할 수 있습니다.** Shared Context UI는 raw events, processed summaries, cloud memory, enterprise memory를 분리해 보여주고, 검색, 미리보기, archive/restore, 처리 설정을 제공합니다.

## 관리형 MCP 도구

IM.codes는 지원되는 SDK형 provider에 daemon이 관리하는 stdio MCP server를 노출합니다. Agent는 같은 runtime scope 도구면 안에서 메모리, Task Pairs 및 Execution Pool 조율, 제어 노드 및 Computer Use(OCU), Cloud Docs, 에이전트 간 메시징, 예약 작업(Cron), Capability 관리, 비공개 별칭, 메시지 고정, 음성 핫워드, P2P 포트 포워딩을 안전하게 처리할 수 있으며 원시 auth token이나 ad hoc shell command를 다룰 필요가 없습니다.

- **메모리 검색·출처·쓰기.** `search_memory`와 `list_memory_summaries`가 바인딩된 메모리 네임스페이스를 조회하고 `get_memory_sources`가 출처 스니펫으로 확장하며, `save_observation`과 `save_preference`가 사실·결정·선호 설정을 저장합니다.
- **Task Pairs 및 Execution Pool.** `pair_create`, `pair_dispatch`, `pair_verdict`, `pair_close`, `pair_task_update`, `execution_pool_get` / `execution_pool_set`이 공급자 간 격리된 `Executor × Auditor` 페어를 조율합니다.
- **제어 노드 및 AI Computer Use.** `list_machines`, `exec_remote`, `send_file_to_machine`, `fetch_file_from_machine`, `computer_use_docs`, `computer_use_call`로 NAT 뒤 머신과 GUI/CDP 자동화를 안전하게 실행합니다.
- **Cloud Docs 및 협업 도구.** `cloud_docs`로 ONLYOFFICE / DocBuilder 문서를 조회·생성·변환·편집·공유하며, 비공개 별칭(`resolve_alias`, `save_alias`), Capability(`capability_*`), 메시지 고정, 음성 핫워드, P2P/포트 포워딩(`p2p_*`, `port_forward_*`)도 함께 제공합니다.
- **에이전트 메시징 및 Cron.** `send_list_targets`와 `send_im_message`(`send_message`)가 보호된 `imcodes send` 파이프라인으로 형제 세션을 조율하고, `cron_create`, `cron_list`, `cron_update`, `cron_delete`(및 `cron_*_self`)가 만료 및 시간대 필드를 포함한 예약 전송을 관리합니다.
- **런타임 신원 바인딩 및 가시성.** Tool call은 런타임에 현재 session, project, user, server에 바인딩되어 위조를 차단하며, Shared Context UI는 공급자별 MCP 준비 상태, 도구 패밀리 게이트, 성능 저하 사유, 마스킹된 최근 호출 기록을 표시합니다.

## 감독된 실행과 Auto Audit

IM.codes는 직접 작성한 supervisor 지시문으로 지원되는 agent session을 턴 단위로 주행할 수 있습니다 —— 각 완료된 턴을 idle 경계에서 구조적으로 판정해 auto-continue, 제어 반환, 또는 audit 루프 발동을 결정하며, 매 라운드마다 "continue"를 직접 입력할 필요가 없습니다.

- **세션별 Auto 모드.** `off`, `supervised`, `supervised_audit`를 세션마다 설정할 수 있어 하나의 정책을 전체에 강제하지 않습니다.
- **idle 경계에서의 완료 판정.** 한 턴이 끝나면 IM.codes가 `complete`, `continue`, `ask_human`을 판정하고, 다음 continue prompt를 같은 session에 다시 보낼 수 있습니다.
- **fail-closed 자동화.** Auto supervision은 timeline/footer에 보이는 상태로 남고, 구조화된 결정을 사용하며, timeout·잘못된 출력·설정 오류가 있으면 추측하지 않고 사용자에게 제어를 돌려줍니다.
- **선택적 audit → rework 루프.** `supervised_audit`에서는 완료된 턴을 자동 감사 파이프라인으로 보내고, 필요하면 같은 session에 재작업 brief를 넣은 뒤 제어를 돌려줄 수 있습니다.
- **전역 기본값 + 세션별 override.** 기본 supervisor backend/model/timeout을 한 번 정해 두고, 필요할 때 각 session에서 backend/model/timeout, audit 모드, custom instructions를 덮어쓸 수 있습니다.
- **실제 IM.codes workflow를 이해.** Auto supervision은 OpenSpec 작업, Team 토론/리뷰 흐름, `imcodes send` 기반 에이전트 간 조정을 사람에게 즉시 넘겨야 하는 이유가 아니라, 에이전트가 계속 수행할 수 있는 정상적인 다음 단계로 해석합니다。

## 주요 기능

### 비공개 별칭

사용자 소유의 재사용 가능한 텍스트 조각을 저장하고 composer에서 `;`를 입력해 검색하거나 `;;(name)` 마커를 직접 삽입할 수 있습니다. 메시지에는 마커가 그대로 보이고 IM.codes가 값을 대역 외로 해석해 agent에 전달합니다. Agent도 managed MCP tools로 별칭을 생성·검색·편집·해석할 수 있습니다. 일괄 목록은 메타데이터만 공개하므로 한 번의 호출로 모든 값이 모델 컨텍스트에 들어가지 않습니다.

### 제어 노드

한 대 또는 여러 컴퓨터를 등록하고 `^`로 대상을 선택하거나 `^^(name)`을 직접 삽입하면, 권한 있는 agent가 선택한 머신에서 작업할 수 있습니다. 범위 지정 명령, 개별 파일 전송, 타입 지정 Computer Use를 같은 대화에서 사용해 컴퓨터 플릿을 조작하고 조율할 수 있습니다. 실행 권한은 소유자가 관리하고 철회할 수 있으며, 노드마다 독립 자격 증명을 사용하고 일반 server/session 목록과 분리됩니다. 다운로드 링크는 만료되지만 설치 패키지는 보관해 재사용할 수 있습니다.

### 내장 4K 원격 데스크톱

지원되는 **Windows, macOS, Linux** 제어 노드 및 서버는 권한 있는 Owner와 Participant에게 브라우저와 모바일에서 실시간 4K 원격 데스크톱을 제공하며, 최대 16대 호스트를 동시에 모니터링·전환하는 멀티 호스트 Desktop Wall도 지원합니다(스크린샷은 4분할 예시). 제어/보기 모드, 디스플레이·해상도·화질 전환, 여러 사용자의 공동 보기와 제어를 지원하며, 모바일에서는 터치 탐색과 가상 마우스로 휴대폰이나 태블릿에서 데스크톱을 온전히 조작할 수 있습니다.

원격 데스크톱은 최적의 연결을 자동 선택하고 직접 연결이 불가능하면 자동으로 폴백합니다. 권한은 언제든 철회할 수 있으며 최종 제어권은 항상 사람이 유지합니다.

### Computer Use 및 브라우저 자동화

지원되는 SDK agent는 타입이 지정된 Computer Use tool로 데스크톱 앱을 제어할 수 있습니다. 크로스플랫폼 데스크톱 앱 제어에는 Leo([iFurySt](https://github.com/iFurySt))가 개발하고 MIT 라이선스로 배포한 [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use)를 통합했으며, 이 통합 기능에 대해 해당 프로젝트에 명확히 크레딧을 표합니다.

브라우저 자동화는 별도로 IM.codes가 구현한 Chrome DevTools Protocol(CDP) 기반 기능입니다. 페이지 열기, 검사, 이동, 클릭, 입력 및 스크립트 평가를 지원하고 기본적으로 구조화된 텍스트를 반환하며 요청할 때만 스크린샷을 첨부합니다. 관리 브라우저는 로컬 루프백 전용 CDP endpoint도 노출하므로 로컬 Python 또는 Node script가 같은 실행 중인 browser instance를 재사용할 수 있습니다.

### 원격 터미널
SSH, VPN, 포트 포워딩 없이 브라우저에서 agent session의 터미널에 접근할 수 있습니다.

### 파일 브라우저와 Git 변경 보기
프로젝트 트리, 업로드 / 다운로드, diff, 변경 요약, 안전한 HTML 빠른 미리보기를 제공합니다. 채팅의 로컬 이미지 링크는 인라인으로 표시되고 클릭하면 플로팅 확대 보기로 열립니다.

### 로컬 웹 프리뷰
배포 없이 로컬 개발 서버를 다른 기기에서 미리볼 수 있습니다.

### 모바일, 워치, 알림
생체 인증, 푸시 알림, shell session 입력, Apple Watch 빠른 응답을 지원합니다.

### OpenSpec Auto Deliver
Spec-driven change를 구조화된 pipeline으로 진행합니다: proposal/spec audit, implementation prompts, manifest-aware validation hints, Team audit/rework, spec/tasks/implementation/tests/risk 자동 채점, fail-closed handoff.

### 협업 코딩
Live session에서 팀원과 함께 pair programming을 하거나, viewer/participant roles로 scoped dev server workspace에 여러 사람을 초대할 수 있습니다.

### 크로스 모델 감사와 Team 토론
단일 모델의 출력을 맹목적으로 신뢰해서는 안 됩니다. Team 토론은 서로 다른 프로바이더와 사고 방식을 가진 여러 agent가 코드 작성 전에 동일한 코드베이스에서 협력 분석을 수행합니다. 각 라운드는 커스터마이징 가능한 멀티 페이즈 파이프라인을 따르며, 각 agent는 이전 기여를 모두 읽은 후 출력합니다. 서로 다른 모델이 서로 다른 유형의 문제를 발견합니다. 이 크로스 프로바이더 교차 검토로 구현 전에 단일 모델이 자주 놓치는 문제를 찾아내어 재작업을 줄일 수 있습니다.

내장 모드는 `audit`(구조화된 audit → review → plan 파이프라인), `review`, `discuss`, `brainstorm`이며, 사용자 정의 페이즈 구성도 가능합니다. Claude Code, Codex, Antigravity CLI, Qwen에서 작동합니다.

### 스트리밍 Transport Agents
[Claude Code SDK](https://github.com/anthropics/claude-agent-sdk-typescript), [Codex SDK](https://github.com/openai/codex/tree/main/sdk/typescript), Antigravity CLI(`agy-sdk`), [OpenClaw](https://openclaw.com), [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes ACP, Pi, Muse Code, CodeBuddy 등 15종 이상의 CLI 및 SDK/transport 에이전트에 대해 네트워크 프로토콜·ACP·로컬 SDK 기반 네이티브 스트리밍(실시간 델타, 도구 추적, 세션 복원)을 제공합니다.

> **OpenClaw 참고:** `imcodes connect openclaw`는 현재 macOS에서만 테스트되었습니다.

### 관리형 MCP 도구면
지원되는 SDK 및 ACP provider는 런타임 범위가 바인딩된 IM.codes 관리형 MCP 도구면을 자동으로 제공받습니다: Memory(검색, 요약, 출처 조회, 관찰·선호 저장), Task Pairs & Execution Pool, 제어 노드 & AI Computer Use(OCU), Cloud Docs(`cloud_docs`), 에이전트 메시징(`send_im_message` / `send_list_targets`), Cron(`cron_*`), Capability, 비공개 별칭, 메시지 고정, 음성 핫워드, P2P 포트 포워딩. UI에는 provider별 ready/degraded 상태가 표시되어 각 모델이 사용 가능한 도구 패밀리를 바로 확인할 수 있습니다.

### 에이전트 간 통신
`imcodes send`로 한 agent가 다른 agent에게 직접 리뷰나 테스트를 요청할 수 있습니다.

같은 flow는 MCP를 통해 SDK형 agent에도 제공됩니다. `send_list_targets`가 유효한 sibling target을 찾고, `send_message`가 scoped text, file references, reply requests, broadcasts를 보냅니다. raw routing credential은 노출되지 않습니다.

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

### 스마트 `@` 선택기
`@`는 프로젝트 파일 검색, `@@`는 Team 대상 agent 선택에 사용됩니다.

### 다중 서버 / 다중 세션 관리
여러 개발 머신을 하나의 대시보드에 연결할 수 있습니다.

### Discord 스타일 사이드바
서버 전환, 계층형 session 트리, 읽지 않음 배지, 고정 패널을 제공합니다.

### 고정 패널
파일 브라우저, 저장소 페이지, sub-session 채팅, 터미널을 사이드바에 고정할 수 있습니다.

### 저장소 대시보드
이슈, PR, 브랜치, 커밋, CI/CD 실행 상태를 앱 안에서 확인할 수 있습니다.

### 예약 작업 (Cron)
cron 스타일로 반복적인 agent workflow를 자동화할 수 있습니다.

SDK형 agent도 MCP를 통해 같은 scheduler를 조작할 수 있습니다. `cron_create`, `cron_list`, `cron_update`, `cron_delete`로 reminder, recurring check, delegated review, follow-up용 structured send를 만들 수 있으며 현재 project/session identity에 바인딩된 상태로 동작합니다.

### 기기 간 동기화
탭 순서와 고정 패널이 서버 설정 API를 통해 동기화됩니다.

### 국제화
UI는 7개 언어를 지원합니다.

### OTA 업데이트
daemon은 npm으로 자체 업그레이드할 수 있고, 웹에서도 트리거할 수 있습니다.

## IM.codes가 아닌 것

- 또 다른 AI IDE가 아님
- 단순 채팅 래퍼가 아님
- 단순 원격 터미널 클라이언트가 아님
- Claude Code, Codex, Antigravity CLI, OpenClaw, Qwen의 대체품이 아님
- 그 위에 놓이는 메시징 / 제어 레이어임

## 아키텍처

```
You (browser / mobile)
        ↓ WebSocket
Server (self-hosted)
        ↓ WebSocket
Daemon (your machine)
        ↓ tmux / transport / managed MCP
AI Agents (Claude Code / Codex / Antigravity CLI / OpenClaw / Qwen / Cursor / Copilot / OpenCode 등)
        ↔ imcodes send (agent-to-agent)
```

daemon은 개발 머신과 NAT 뒤 제어 노드에서 실행되며 tmux / ConPTY 기반 process-backed sessions와 SDK · ACP · 네트워크 프로토콜 기반 transport-backed sessions(Claude Code SDK, Codex SDK, Antigravity CLI, OpenClaw gateway, Qwen, Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, CodeBuddy)를 관리합니다. 또한 지원되는 provider에 runtime-scoped Memory, Task Pairs, 제어 노드/OCU, Cloud Docs, Send, Cron, Capability, 별칭, 고정, 음성 핫워드, P2P 도구를 노출하는 managed MCP server를 소유합니다. 셀프 호스팅 서버는 기기와 daemon 간의 세션, Cloud Docs, 4K 원격 데스크톱 스트림을 중계합니다. 모든 데이터는 자신의 인프라 안에 남습니다.

## 설치

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## 빠른 시작

> **Self-host를 강하게 권장합니다.** 공유 인스턴스 `app.im.codes`는 테스트 용도입니다.

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

이 명령은 머신을 바인드하고, daemon을 시작하고, 시스템 서비스로 등록한 뒤, 웹 / 모바일 대시보드에 해당 머신을 표시합니다.

### OpenClaw 연결

OpenClaw가 로컬에서 실행 중이라면 daemon 머신에서 IM.codes를 OpenClaw gateway에 연결할 수 있습니다.

```bash
imcodes connect openclaw
```

이 명령은 다음을 수행합니다.

- 기본적으로 `ws://127.0.0.1:18789`에 연결
- `~/.openclaw/openclaw.json`의 token 자동 재사용
- OpenClaw의 main / child session을 IM.codes에 동기화
- `~/.imcodes/openclaw.json`에 설정 저장
- daemon을 재시작해 자동 재연결 가능하게 함

```bash
imcodes connect openclaw --url ws://127.0.0.1:18789
OPENCLAW_GATEWAY_TOKEN=... imcodes connect openclaw
imcodes connect openclaw --url wss://gateway.example.com
```

참고:

- TLS 없는 원격 `ws://`는 `--insecure`가 필요
- `imcodes disconnect openclaw`로 저장된 설정 삭제 및 연결 해제 가능
- 현재 이 흐름은 macOS에서만 테스트됨

## Self-Host

### 원커맨드 설정

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

### 수동 설정

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # generates .env with random secrets, prints admin password
docker compose up -d
```

생성되는 `docker-compose.yml` 은 PostgreSQL 이미지로 `pgvector/pgvector:pg18` 을 사용합니다.

## Windows (실험적)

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

## 요구 사항

- macOS 또는 Linux
- Windows (실험적, ConPTY 사용)
- Node.js >= 22
- Linux / macOS에서는 tmux
- Claude Code(CLI 또는 SDK), Codex(CLI 또는 SDK), Antigravity CLI, OpenClaw, Qwen, Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, CodeBuddy 중 하나 이상

## 프로젝트 정보

개인 프로젝트입니다. 제가 직접 작성한 코드는 거의 없으며, 대부분 [Claude Code](https://github.com/anthropics/claude-code)가 만들고 [Codex](https://github.com/openai/codex)와 Antigravity CLI도 중요한 기여를 했습니다.

## 고지 사항

IM.codes는 독립적인 소스 공개(source-available) 프로젝트이며 Anthropic, OpenAI, Google, Alibaba, OpenClaw 등과 제휴, 보증, 후원 관계가 없습니다.

## 라이선스

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [상용 라이선스 안내](../COMMERCIAL-LICENSE.md) | [서드파티 고지](../THIRD_PARTY_NOTICES.md)

- **비프로덕션 및 개인 프로덕션 사용:** 저작권·라이선스 고지와 상표 제한을 준수하는 범위의 비프로덕션 평가·테스트·복제·수정·재배포는 조직 규모와 무관하게 무료입니다. 개인이 본인 기기/서버에서 개인 개발·학습·연구·개인 셀프호스팅 목적으로 사용하는 경우 소속 회사 규모와 관계없이 영구 무료입니다(조직의 중앙 배포/사내 공유 및 제3자 호스팅/SaaS/화이트라벨 상용 서비스 제외).
- **소규모 팀 내부 프로덕션 사용:** 법인·관계사 및 모든 배포 인스턴스를 **합산**하여 활성 사용자/시트 **<= 5명** **및** 전체 조직 인원 **<= 50명**을 모두 충족하는 경우에만 추가 사용 허가 무료 범위에 포함됩니다.
- **추가 사용 허가 제외(상용 라이선스 필요):** 전환일 이전에는 합산 기준 초과 내부 프로덕션 사용(예: `6/50` 또는 `5/51`)이나 인원 규모와 무관한(1인 포함) 호스팅·멀티테넌트 SaaS·화이트라벨 상용 서비스 프로덕션 사용은 추가 사용 허가 대상에서 제외되며 `support@im.codes`로 상용 라이선스가 필요합니다.
- **전환일:** 각 버전 공개 후 4년 뒤(본 릴리스는 `2030-11-26`) [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)으로 전환됩니다.

© 2026 [IM.codes](https://im.codes)
