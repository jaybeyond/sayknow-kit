<div align="center">

<img src="public/sayo-logo.png" alt="SayKnow Kit 문어 마스코트 Sayo" width="180" />

# SayKnow Kit

**macOS 메뉴바와 Windows 트레이를 위한 크로스 플랫폼 AI 키트 — 번역 · 채팅 · 클립보드를 팝오버 하나에 담았습니다.**

`say` (말하다) + `know` (알다) — 말하면 바로 이해되는 컨셉.

**한국어** · [English](README.md) · [日本語](README.ja.md) · [中文](README.zh.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Tiếng Việt](README.vi.md)

[![macOS](https://img.shields.io/badge/macOS-11%2B-black?logo=apple)](https://www.apple.com/macos/) [![Windows](https://img.shields.io/badge/Windows-10%2F11-blue?logo=windows)](https://www.microsoft.com/windows)
[![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black)](https://tauri.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

## 개요

SayKnow Kit는 **macOS 메뉴바 또는 Windows 시스템 트레이에 상주**하는 AI 키트입니다. 단축키 한 번이면 팝오버가 열리고 번역, 채팅, 클립보드 히스토리를 한곳에서 사용합니다.

**OpenRouter BYOK (Bring Your Own Key)** · **NVIDIA** · **Z.AI** · **Custom 엔드포인트**는 물론 **Claude · Codex · Gemini · Grok · Cursor 계정 로그인**까지 한 창에서 전환할 수 있으며, OpenRouter만으로도 GPT-4o · Claude · Gemini · Llama 등 360+ 모델을 키 하나로 호출할 수 있습니다.

## 주요 기능

### 번역
- ⚡ **자동 번역** — 타이핑이 멈추면 1.5초 후 자동 호출
- ⌨️ **수동 번역** — macOS에서는 `⌘⏎`, Windows에서는 `Ctrl+Enter` 또는 번역 버튼을 누를 때만 호출 (비용 절약)
- 🪄 **수정 번역 (Refine)** — 정중히·캐주얼·짧게·비즈니스·직역 프리셋 + 자유 프롬프트
- ⏹ **정지** — 응답 느릴 때 진행 중 호출 즉시 취소
- 🔄 **36개 번역 언어** — 동·서·북·동유럽, 동남아, 남아시아, 중동, 아프리카
- 📚 **용어집 (Glossary)** — 회사명·고유명사 일관 번역
- ✏️ **시스템 프롬프트 커스터마이징** — 번역/수정 프롬프트 직접 편집

### 챗 (일반 · 코딩 모드)
- 💬 **일반 모드** — 가벼운 Q&A를 같은 창에서. 멀티 대화 사이드바, 자동 제목 생성, 재생성·편집·복사·정지 및 번역 모델 공유
- 🧑‍💻 **코딩 모드 (Sayknow-CLI / `skc`)** — 설정(일반) 또는 상단 탭 설정 드롭다운(`⚙️`)에서 바로 전환. 로컬 `skc --mode acp`에 연결해 작업 폴더 선택, 파일 읽기·수정(인라인 Diff), bash 실행, 웹·브라우저, `/skill:` 자동완성, 도구별 권한 승인 카드를 지원
- 🎛️ **코딩 모델 선택기·바로 로그인** — 왼쪽 아이콘 레일에서 제공자를 전환하고 최신순 정렬·검색으로 모델을 고르며, 같은 팝오버 안에서 추론 강도 조절과 새 제공자 로그인(브라우저 OAuth·API 키)까지 터미널 없이 바로 처리
- 🧵 **여러 대화 동시 실행** — 답변이 오는 동안 다른 대화나 폴더로 옮겨도 작업은 계속되고, 대화 버튼에 실행 중 개수와 응답 필요·오류·완료 표시가 나타남
- 🔐 **권한은 앱 이름으로(macOS)** — 에이전트가 실행하는 명령이 앱의 하위 프로세스로 돌아 macOS 권한 요청에 터미널이 아닌 SayKnow Kit이 표시됨
- ⚡ **`skc` 원클릭 설치** — 설정 → 일반(또는 코딩 모드 미설치 화면)에서 버튼 한 번으로 Bun 및 `sayknow-cli`를 자동 설치·업데이트하고 로컬 `~/.skc` 계정·모델·스킬·MCP를 그대로 공유
- 📎 **파일·이미지 첨부** — 입력창에 파일이나 이미지를 끌어다 놓거나 붙여넣기·클립 버튼으로 골라 두 모드 모두에서 보낼 수 있음. 코딩 모드는 이미지, 작은 텍스트 파일은 내용, 큰 파일·폴더는 실제 경로로 전달

### 클립보드
- 📋 **클립보드 히스토리** — 복사한 내용을 백그라운드로 수집, 본문과 주석을 함께 검색
- 🗒️ **메모** — 복사 없이 메모지처럼 직접 작성·수정, 클립과 한 목록에 섞여 보이고 클릭하면 복사. `전체 / 클립 / 메모`로 골라 보기, 자동 삭제되지 않음
- 📝 **주석** — 왜 남겼는지 클립마다 적어둘 수 있음
- 📌 **고정** — 고정한 항목은 개수 제한과 삭제를 모두 통과
- ➡️ **번역창으로 보내기** — 항목을 바로 번역 탭으로 전달
- 🧹 **2단계 삭제** — 고정·메모 빼고 지우기 / 전체 삭제
- 🔒 **민감정보 회피** — 빈 값, OTP 형태 문자열, PEM 키 블록은 저장하지 않음. 비밀번호 관리자가 "기록하지 말 것"으로 표시한 복사(macOS `ConcealedType`·`TransientType`, Windows `ExcludeClipboardContentFromMonitorProcessing`·`Clipboard Viewer Ignore`·`CanIncludeInClipboardHistory=0`·`CanUploadToCloudClipboard=0`)는 읽지도, 원격 동기화하지도 않음

### 사용량
- 📊 **에이전트 사용량** — Claude Code · Codex · SayKnow CLI가 로컬에 남긴 세션 로그를 그대로 읽음
- ⏱ **5시간 블록** — 구독이 실제로 계량하는 과금 창, 남은 시간과 분당 소모율 표시
- 🚦 **실제 한도** — CLI가 기록해 둔 5시간 / 주간 사용률과 리셋 시각
- 🔍 **오래된 값 표시** — 이미 리셋된 창은 취소선 처리, 현재 값처럼 그리지 않음
- 🧮 **Claude 앱 한도** — Claude 데스크톱 앱이 남긴 한도 기록(5시간·주간)을 설정 없이 읽음. Claude Code와 같은 계정의 기록만 쓰고, 리셋 시각은 기록에서 추정한 값이라 "약"으로 표시
- 🔌 **네트워크 없음** — 아무것도 전송하지 않고 추가 로그인도 필요 없음
- 🧰 **도구 탭 안에 위치** — 사용량 카드는 도구 탭의 화면 밝기 바로 아래에 있습니다

### 도구
- **앱 내부 청소(macOS)** — 도구 › 청소 탭에서 사용합니다. 비대화형·인증 차단 동작을 확인한 Mole **1.38.1**이 필요합니다. 외부 Terminal이나 로그인 셸을 열지 않고 한 작업씩 사용자 권한으로 실행하며, 관리자 권한이 필요한 작업은 건너뜁니다. **기록·설정 정리**는 다운로드·알림·사용 기록과 오래된 앱 상태, 손상된 설정을 정리하고 Finder·Dock 캐시와 파일 연결 정보를 새로 만듭니다. 실행 중인 앱을 종료하지 않으며, Dock과 알림 센터만 재시작될 수 있습니다. 메모리 압력은 확인하지만 관리자 권한이 필요한 메모리 해제(purge)는 실행하지 않습니다. 사용 기록 DB의 WAL 삭제에는 기록 손실 위험이 있습니다. 다른 Mole 버전은 인증 동작을 검증하기 전까지 실행을 차단합니다. 미리보기는 정리 대상을 삭제하지 않지만 Mole의 미리보기 보고서는 저장할 수 있습니다. 실제 정리는 사용자 파일과 설정을 변경하며, 상단 새로고침은 미리보기만 실행합니다. **청소**가 끝나면 Mole이 삭제했다고 보고한 항목과 확보 용량을 위에 보여 주고 목록을 다시 조회합니다. 앱이 실행 중에 다시 만드는 캐시는 곧 다시 생기고, Mole이 보호하는 항목은 삭제하지 않습니다. 휴지통과 다른 앱의 데이터는 이 앱에 전체 디스크 접근 권한이 있어야 삭제되며, 권한이 없으면 안내와 설정 열기 버튼을 표시합니다(권한을 켠 뒤 앱 재시작 필요). 시간 초과나 앱 종료 시 앱이 실행한 프로세스 그룹만 종료하고 기존 Terminal 세션은 건드리지 않습니다.
- **앱 삭제(macOS)** — **삭제…**는 확인창을 열며 즉시 삭제하지 않습니다. Mole로 앱 목록과 정확한 번들 ID로 연결된 관련 데이터를 보여 주고, 관련 항목은 기본으로 선택하지 않습니다. `/Applications`·`~/Applications`의 직접 설치 앱과, 그 위치에서 쓰기 가능한 로컬 APFS 볼륨의 `/Volumes/<mount>/APPS/<name>.app`로 연결되는 절대 경로 한 단계 바로가기를 검사합니다. 확인창에 바로가기와 실제 앱 본체를 따로 표시하며, 바로가기 → 앱 본체 → 직접 선택한 관련 항목 순서로 휴지통에 옮깁니다. 결과는 항목별로 표시합니다. 바로가기만 이동된 것은 앱 삭제 성공이 아니며, 미확인 결과도 성공으로 표시하지 않습니다. Mole과 같이 실행 중인 앱은 먼저 종료한 뒤 옮기고, `/Applications`의 관리자 소유 앱은 macOS 관리자 암호를 물으며, 직접 이동이 막힌 앱은 Finder를 통해 다시 시도합니다. 이 앱 자신과 macOS 시스템 앱, 보호·변경·검증 불가 대상은 거부합니다. 실행 중인 프로세스가 삭제 대상과 무관한지 확인할 수 없으면 삭제를 차단하고 PID를 표시하므로, 해당 앱을 정상 종료한 뒤 다시 조회해야 합니다. 자동 재시도·롤백·영구 삭제로 전환하지 않습니다.
- 📶 **인터넷 속도 측정(macOS 12 이상)** — macOS에 들어 있는 `networkQuality`로 Apple 측정 서버까지의 다운로드·업로드 속도와 지연 시간을 잽니다. 측정 시작을 눌렀을 때만 실행되고, 도구 › 상태 탭에 있으며, 약 20초 동안 다운로드·업로드 속도를 계기판으로 실시간 표시합니다. 데이터를 수백 MB 사용하며, 중간에 취소할 수 있습니다.
- 🌞 **화면 밝기(macOS 전용)** — 외부 화면은 DDC/CI(HDMI/DP/USB-C), 지원되는 Mac 내장 패널은 IOKit 백라이트로 하드웨어 수준에서 제어합니다. 외부 DDC 기능은 하드웨어에 따라 다릅니다. IOKit 직접 접근을 사용할 수 없는 최신 지원 Mac에서는 macOS 제어 센터 접근성 UI 자동화를 사용하며, 두 내장 경로 모두 macOS 전용입니다.
- 🔌 **화면 전원(macOS 전용)** — Lunar식 블랙아웃. 외부 화면을 macOS에서 연결 해제해서 출력을 끊습니다. 미러링이 아닙니다. USB·충전은 유지됩니다. DDC가 되는 모니터는 그 전에 밝기·명암도 0으로 내립니다. DDC 대기는 일부 모니터를 앱으로 못 깨우는 수면으로 넣어서 쓰지 않습니다.
- 🎚️ **한 번에 전부** — 슬라이더 하나로 모든 화면을 함께, 또는 각각 조절
- 📊 **시스템 상태** — 시스템 CPU·메모리·시스템 디스크와 함께, macOS(Apple Silicon)에서는 권한 상승 없이 읽는 SoC 다이 온도를 표시합니다. Windows이거나 신뢰할 수 있는 센서를 읽지 못하면 사용할 수 없음으로 표시합니다.
- 📈 **최근 1시간 그래프 · 상위 앱** — CPU·GPU·메모리·온도·네트워크를 작은 그래프로, CPU와 메모리를 많이 쓰는 앱 상위 5개를 함께 표시. 기록은 도구 탭이 열려 있는 동안 쌓이고, 메뉴바 표시나 경고 알림을 켜 두면 창이 닫혀 있어도 쌓임
- 🔔 **메뉴바 수치 · 경고 알림** — 메뉴바 아이콘 옆에 CPU·메모리·GPU·온도 중 하나를 띄우고(macOS), CPU 과부하·메모리 부족·고온·디스크 부족·배터리 부족을 알림으로 알려 줌. 설정 → 시스템 모니터에서 켜며, 켜 둔 동안에만 창이 닫혀도 5초마다 측정
- 🖥️ **LAN 화면 공유 및 원격 제어 (도구 › 원격)** — 같은 로컬 네트워크의 macOS·Windows 기기 간 TLS 1.3 기반 화면 공유·원격 제어(UDP 47830 탐색, TCP 47831 스트림, IPv4 전용, 동시 1세션 제한). 최초 연결 시 1회용 6자리 PIN(SPAKE2)으로 페어링하며 로컬 `remote-trusted.json`(`0600`)에 신뢰 기기로 저장해 원클릭 재연결 및 선택적 자동 승인(기본 꺼짐)을 지원합니다. 단일 **클립보드 동기화** 토글(기본 꺼짐·수신 텍스트는 히스토리 및 Windows Win+V/클라우드 클립보드에 미기록), 항상 표시되는 플로팅 인디케이터, 트레이 연결 해제, 긴급 종료 단축키(`Ctrl+Opt+Shift+Esc` macOS / `Ctrl+Alt+Shift+Esc` Windows)를 제공합니다. 호스트 기능은 **macOS 12.3+**(화면 기록 + 제어용 손쉬운 사용 권한 필요, ad-hoc 업데이트 후 로컬 네트워크 재허가 필요 시 수동 `IP:포트` 연결 가능) 또는 **Windows 10 1703+**(Windows N/KN은 Media Feature Pack 필요, 방화벽은 **개인 네트워크 전용** 허용 권장)가 필요합니다.
- ⌨️ **키보드 친화적** — 슬라이더는 놓을 때 한 번만 커맨드를 보냅니다

### 프로바이더
- 🌐 **OpenRouter BYOK** — 360+ 모델 검색 콤보박스, 폴백 모델 자동 재시도
- 🟩 **NVIDIA** — build.nvidia.com 호스팅 모델(DeepSeek·Kimi·Nemotron 등), `nvapi-` 키
- 🧠 **Z.AI (GLM)** — 종량제 API 또는 GLM Coding Plan 엔드포인트로 GLM 모델 사용. 제공자마다 키를 따로 키체인에 보관
- 🔐 **계정 로그인 (OAuth)** — Claude · Codex · Gemini · Grok · Cursor 계정으로 브라우저에서 로그인해 바로 사용
- 🔧 **Custom 엔드포인트** — 임의의 OpenAI 호환 베이스 URL 등록 (자체 호스팅, vLLM, LM Studio 등)

### 창 / UX
- 📐 **컴팩트 가로 모드** — 720×240 좌우 분할 레이아웃. 늘 띄워놓고 사용하기에 적합
- 🪟 **창 크기 토글** — 헤더에서 컴팩트 ↔ 노멀(480×580) 한 번에 전환
- 📌 **윈도우 핀** — 자동 숨김 끄기 (긴 글 다듬을 때)
- 📋 **클립보드 자동 가져오기** — macOS에서는 `⌃⌥⌘S`, Windows에서는 `Ctrl+Alt+Shift+S`로 열 때 다른 앱에서 복사한 텍스트 자동 채움
- 🕘 **번역 기록** — 검색 가능, 핀으로 영구 보존
- 💰 **사용량 추적** — 일/월 토큰 + 비용 집계
- 🌓 **다크/라이트/시스템** 자동 추종
- 🌍 **8개 UI 언어** — 시스템 언어 자동 감지 (한·영·일·중·스페인·프랑스·독일·베트남)
- 🔒 **시스템 자격 증명 저장소** — macOS Keychain / Windows Credential Manager에 저장하며 평문으로 저장하지 않음
- 🆕 **새 버전 확인** — 하루 한 번 GitHub 최신 릴리스를 확인해 설정 톱니에 점으로 표시하고, 체크섬이 함께 있는 릴리스 페이지로 보냅니다. 몰래 설치하지 않습니다. macOS는 ad-hoc 서명, Windows는 미서명 설치 파일이라 내려받는 것은 사용자의 선택으로 남깁니다.

## 시스템 요구사항

- **macOS 11.0 (Big Sur) 이상, Apple Silicon (aarch64)**
- **Windows 10 또는 11, x64**
- OpenRouter API 키 — [openrouter.ai/keys](https://openrouter.ai/keys) 에서 발급

## 설치

### v0.5.0 공식 설치 프로그램 (권장)

[공식 GitHub Release](https://github.com/jaybeyond/sayknow-kit/releases)에서만 다운로드하고 `SHA256SUMS.txt`로 확인하세요.

**macOS (Apple Silicon):** `SayKnow-Kit_0.5.0_aarch64.dmg`를 열어 앱을 `/Applications`로 드래그합니다. v0.5.0 앱은 **임시(ad-hoc) 서명만** 적용되며 Developer ID와 공증(notarization)이 없으므로 Gatekeeper 경고가 예상됩니다. macOS 13 이상에서는 우클릭 우회가 통하지 않습니다. 앱을 한 번 실행한 뒤 **시스템 설정 → 개인정보 보호와 보안 → 그래도 열기**를 누르세요. 또는 격리 속성을 직접 제거해도 됩니다:

```bash
xattr -dr com.apple.quarantine "/Applications/SayKnow Kit.app"
```

손쉬운 사용 권한을 허용했는데도 계속 요청한다면, 저장된 항목이 업데이트된 임시 서명과 더 이상 일치하지 않는 경우입니다. 항목을 초기화하고 앱을 다시 시작하세요:

```bash
tccutil reset Accessibility com.sayknow.app
```

반드시 먼저 `/Applications`로 옮기세요. DMG나 다운로드 폴더에서 바로 실행하면 macOS가 임의의 읽기 전용 위치에서 앱을 실행해, 내장 화면 밝기에 필요한 손쉬운 사용 권한이 저장되지 않습니다.

**Windows (x64):** `SayKnow-Kit_0.5.0_x64-setup.exe`(NSIS) 또는 `SayKnow-Kit_0.5.0_x64_en-US.msi`를 실행합니다. 설치 프로그램은 **서명되지 않았으며** SmartScreen 경고가 예상됩니다. 공식 Release와 `SHA256SUMS.txt` 확인 후에만 “추가 정보 → 실행”을 선택하세요.

### 제거

- **macOS:** SayKnow Kit를 종료한 뒤 `/Applications/SayKnow Kit.app`을 삭제
- **Windows:** 설정 → 앱 → 설치된 앱 → SayKnow Kit → 제거
### 소스에서 빌드

```bash
git clone https://github.com/jaybeyond/sayknow-kit.git
cd sayknow-kit
pnpm install
pnpm tauri build
# → src-tauri/target/release/bundle/dmg/SayKnow Kit_x.x.x_aarch64.dmg
```

## 사용법

### 첫 실행

1. macOS에서는 메뉴바(시계·와이파이 옆), Windows에서는 시스템 트레이에 아이콘이 나타납니다. **Dock/작업 표시줄에는 표시되지 않습니다**.
2. 트레이 아이콘 클릭 → 팝업 → OpenRouter API 키 입력 → "연결하고 시작"
3. 키는 시스템 자격 증명 저장소(macOS Keychain 또는 Windows Credential Manager)에 자동 저장됩니다.

### 일반 사용 (자동 번역)

1. 트레이 클릭 또는 macOS `⌃⌥⌘S` / Windows `Ctrl+Alt+Shift+S` → 팝업 열림 (아이콘 우클릭 → 종료)
2. 상단에서 원본/대상 언어 선택 (또는 자동 감지)
3. 입력창에 텍스트 입력 → 1.5초 후 자동 번역
4. 결과 복사 (📋 아이콘)

### 수정 번역 (Refine)

번역 결과 위에서 톤 다듬기:
- **정중히 / 캐주얼 / 짧게 / 비즈니스 / 직역** 프리셋
- ✨ **직접 지시** — 자유 프롬프트 (예: "좀 더 다정한 어조로")

### 단축키

| 단축키 | 동작 |
|---|---|
| `⌃⌥⌘S` (macOS) | 팝업 열기/닫기 (글로벌) |
| `Ctrl+Alt+Shift+S` (Windows) | 팝업 열기/닫기 (글로벌) |
| `⌃⌥⌘1`–`⌃⌥⌘4` (macOS) / `Ctrl+Alt+Shift+1`–`4` (Windows) | 번역 / 채팅 / 클립보드 / 도구 탭으로 바로 열기 (글로벌) |
| `⌃⌥⌘M` (macOS) / `Ctrl+Alt+Shift+M` (Windows) | 어디서나 바로 새 메모 (글로벌) |
| `⌘1`–`⌘4` (macOS) / `Ctrl+1`–`4` (Windows) | 탭 이동 |
| `⌘/` (macOS) / `Ctrl+/` (Windows) | 전체 단축키 보기 — 설정 → 단축키 |
| `⌘⏎` (macOS) | 수동 모드에서 즉시 번역 |
| `Ctrl+Enter` (Windows) | 수동 모드에서 즉시 번역 |

### 설정 (별도 창)

메뉴 popover의 ⚙️ → **"설정"** 버튼 → 별도 윈도우 (사이드바 + 페이지):
- **일반** — 자동/수동 모드, 클립보드 자동, 핀, 테마, 앱 언어
- **단축키** — 모든 단축키를 쓰는 곳별로 정리, 다른 앱이 이미 쓰는 전역 키는 표시
- **연결** — 기본 모델, 폴백 모델, 로그아웃
- **용어집** — 용어 페어 등록 ("백엔드팀" → "Backend Team")
- **시스템 프롬프트** — 번역/수정 프롬프트 직접 편집 (변수: `{from}`, `{to}`, `{glossary}`)
- **사용량** — 일/월 토큰·비용
- **시스템 모니터** — 메뉴바 수치 표시, 경고 알림
- **정보** — 버전, GitHub, OpenRouter 링크

### 클립보드 자동 가져오기

설정 → 일반 → macOS에서는 `⌃⌥⌘S`, Windows에서는 `Ctrl+Alt+Shift+S`로 열 때 클립보드 자동 가져오기를 켠 뒤:
1. 다른 앱에서 텍스트 선택 → macOS에서는 `⌘C`, Windows에서는 `Ctrl+C`
2. macOS에서는 `⌃⌥⌘S`, Windows에서는 `Ctrl+Alt+Shift+S` → SayKnow Kit 열림 → 입력창에 자동 채움
3. (자동 모드면) 1.5초 후 번역됨

## 보안

OpenRouter API 키는 **청구되는 자격증명**이라 평문으로 저장하지 않습니다. 운영체제의 자격 증명 저장소를 사용합니다.

- macOS **Keychain** (`com.sayknow.app`)
- Windows **Credential Manager**

설치 프로그램은 공식 GitHub Release에서만 받고 `SHA256SUMS.txt`를 확인하세요. v0.5.0 macOS 앱은 Developer ID·공증 없이 임시(ad-hoc) 서명되며, Windows 설치 프로그램은 Authenticode 없이 서명되지 않았습니다. Gatekeeper와 SmartScreen 경고가 예상됩니다.

## 개발 환경

```bash
# Node 20+ + pnpm 9+
node -v && pnpm -v

# Rust (Tauri 빌드용)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
. "$HOME/.cargo/env"

# Xcode Command Line Tools
xcode-select --install

# 아이콘 변환용 (선택)
brew install librsvg
```

```bash
pnpm install
pnpm tauri dev      # 개발 서버 + 윈도우
pnpm tauri build    # 프로덕션 .app + .dmg
```

## 기술 스택

| 영역 | 기술 |
|---|---|
| 프레임워크 | Tauri 2 + Vite 8 + React 19 |
| 언어 | TypeScript (strict) + Rust |
| 스타일 | Tailwind v4 + shadcn/ui |
| 아이콘 | Lucide React |
| 저장 | localStorage + macOS Keychain (`keyring` crate) |
| Tauri 플러그인 | `positioner`, `global-shortcut`, `clipboard-manager`, `opener`, `http`, `log` |
| 외부 API | OpenRouter / NVIDIA / Z.AI / OAuth (Claude · Codex · Gemini · Grok · Cursor) / 임의 OpenAI 호환 엔드포인트 |

## 최근 업데이트

### 새 기능
- **챗 탭** — 멀티 대화 + 재생성 / 편집 / 복사 / 정지
- **멀티 프로바이더** — OpenRouter, NVIDIA, Z.AI, 계정 로그인(OAuth), Custom 엔드포인트를 한 화면에서 전환
- **컴팩트 가로 모드** — 720×240 좌/우 분할 레이아웃, 상시 띄워두기 좋음
- **창 크기 토글** — 헤더 버튼으로 컴팩트 ↔ 노멀 즉시 전환

### 개선 / 버그 픽스
- macOS "복원하시겠습니까?" 대화상자 차단 (`NSQuitAlwaysKeepsWindows=false`, `LSUIElement=true`)
- positioner 트레이 좌표 미캐시 상태에서 `move_window` 호출 시 발생하던 macOS 크래시(`SIGABRT`) 차단
- 기록을 클릭해 복원할 때 같은 텍스트가 재번역되던 문제 수정
- 핀 상태에서 본문이 사라지던 애니메이션 회귀 수정
- 중국어 라벨을 네이티브 표기로(`简体中文 / 繁體中文`)
- 프로바이더에 따라 API 키 라벨이 동적으로 바뀌도록
- 8개 로케일의 누락된 43개 키 보충 (총 ~250개 문자열)
- localhost로 향하는 `fetch`의 CORS 우회를 위해 `tauri-plugin-http` 적용

## 로드맵

- [ ] 시스템 전역 텍스트 선택 → 단축키 → 즉시 번역
- [ ] 즐겨찾는 표현 저장
- [ ] 시스템 시작 시 자동 실행
- [x] Windows 지원 (출시된 x64 지원)
- [ ] Apple 코드사이닝 + 노터라이즈
- [ ] OCR (스크린샷 영역 번역)
- [ ] 로컬 LLM 직접 통합 (Ollama / LM Studio)
- [ ] 모델 추천 / 비교 모드

## 기여

PR 환영합니다. 큰 변경은 이슈 먼저 열어 논의해 주세요.

## 라이선스

[MIT](LICENSE)
