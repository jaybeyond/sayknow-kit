<div align="center">

<img src="public/sayo-logo.png" alt="Sayo, the SayKnow Kit octopus mascot" width="180" />

# SayKnow Kit

**Cross-platform AI kit for the macOS menu bar and Windows tray — translate, chat, and clipboard history in one popover.**

`say` + `know` — speak it, understand it.

[한국어](README.ko.md) · **English** · [日本語](README.ja.md) · [中文](README.zh.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Tiếng Việt](README.vi.md)

[![macOS](https://img.shields.io/badge/macOS-11%2B-black?logo=apple)](https://www.apple.com/macos/) [![Windows](https://img.shields.io/badge/Windows-10%2F11-blue?logo=windows)](https://www.microsoft.com/windows)
[![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black)](https://tauri.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

## Overview

SayKnow Kit lives in your **macOS menu bar or Windows system tray**. One shortcut opens a small popover holding the three tools you reach for all day: **translate** (fires on its own when you stop typing), **chat**, and **clipboard history**. No more switching tabs to a translator and pasting back and forth.

Switch providers in one window: **OpenRouter BYOK** (Bring Your Own Key, 360+ models), **NVIDIA**, **Z.AI**, **Claude / Codex / Gemini / Grok / Cursor** account sign-in, or any **Custom** OpenAI-compatible endpoint you point it at.

## Features

### Translate
- ⚡ **Auto translate** — fires 1.5s after you stop typing
- ⌨️ **Manual mode** — press `⌘⏎` on macOS or `Ctrl+Enter` on Windows, or use the button (saves tokens)
- 🪄 **Refine** — polite / casual / shorter / business / literal presets + custom prompt
- ⏹ **Stop** — abort an in-flight call when the model is slow
- 🔄 **36 translation languages** — across Asia, Europe, the Middle East, and Africa
- 📚 **Glossary** — keep company names, jargon, and proper nouns consistent
- ✏️ **Custom system prompt** — edit the translate / refine prompts directly

### Chat (Standard & Coding Mode)
- 💬 **Standard mode** — lightweight Q&A in the same window with multi-conversation sidebar, auto-generated titles, regenerate / edit / copy / stop, and shared translation models
- 🧑‍💻 **Coding mode (Sayknow-CLI / `skc`)** — toggle directly from Settings → General or the top tab bar's Settings dropdown (`⚙️`). Connects to local `skc --mode acp` for workspace folder selection, file read/edit with inline diffs, bash execution, web/browser tools, `/skill:` completion, and per-tool permission approval cards
- 🎛️ **Coding model picker & in-picker sign-in** — switch providers on the left icon rail, search available models sorted newest-first, adjust reasoning effort in the same popover, and sign in to new providers (browser OAuth or API key) directly from the picker without opening a terminal
- 🧵 **Conversations in parallel** — switch to another conversation or folder while a reply is still coming; the conversations button shows how many are running and which need an answer, failed or finished
- 🔐 **Permissions in the app's name (macOS)** — commands the agent runs are children of the app, so macOS asks on behalf of SayKnow Kit instead of a terminal
- ⚡ **One-click `skc` installer** — install or update Bun + `sayknow-cli` in one click from Settings → General (or Coding Mode's setup card) and share your local `~/.skc` credentials, models, skills, and MCP servers
- 📎 **Files & images** — drag files or images onto the chat input (or paste them, or pick them with the clip button) to send them in both modes; Coding mode passes images, small text files as resources and larger files or folders as real paths

### Clipboard
- 📋 **Clipboard history** — everything you copy, captured in the background and searchable across text and notes
- 🗒️ **Memos** — write sticky notes directly, no copy needed; they sit in the same list as clips, copy on click, filter with `All / Clips / Memos`, and are never auto-removed
- 📝 **Notes** — annotate an entry so you remember why you kept it
- 📌 **Pin** — pinned entries survive both the size cap and a clear
- ➡️ **Send to translate** — push any entry straight into the translate tab
- 🧹 **Two-tier clear** — drop everything except pins and memos, or wipe everything
- 🔒 **Skips secrets** — blanks, OTP-shaped strings and PEM key blobs are never stored; copies a password manager marks as not to be recorded (macOS `ConcealedType` / `TransientType`; Windows `ExcludeClipboardContentFromMonitorProcessing`, `Clipboard Viewer Ignore`, `CanIncludeInClipboardHistory=0`, `CanUploadToCloudClipboard=0`) are not even read or synced

### Usage
- 📊 **Agent usage** — Claude Code, Codex and SayKnow CLI, read from the session logs they already write locally
- ⏱ **5-hour blocks** — the billing window subscriptions actually meter on, with time left and burn rate
- **Real quota** — Codex plan limits refresh from OpenAI; other provider limits come from their local records when available
- **Honest staleness** — old or reset readings are never drawn as your current level
- 🧮 **Claude app limits** — reads the 5-hour and weekly limits the Claude desktop app records, with no setup. Only the account Claude Code is signed in to is used; reset times are estimated from that history and say "about"
- **Codex network request** — reads account limits from OpenAI using the existing local Codex login; its token stays in the backend and is not saved by SayKnow Kit
- 🧰 **Lives in Tools** — the usage cards sit in the Tools tab, right under screen brightness

### Tools
- **In-app cleanup (macOS)** — requires Mole **1.38.1**, whose noninteractive/no-auth behavior has been checked. No external Terminal or login-shell startup is used. **Clean up** and **History & settings cleanup** run one at a time with user-level access; administrator-only tasks are skipped. History & settings cleanup cleans download, notification and usage history, old app states and damaged settings, and rebuilds Finder and Dock caches and file associations. It does not quit running apps; only the Dock and Notification Center may restart. It checks memory pressure but does not run the administrator-only memory release (`purge`). Deleting the usage database WAL can lose records. Other Mole versions are rejected until their no-auth behavior is checked. Preview does not delete cleanup targets, but Mole can write its preview report. Actual cleanup still modifies user files and settings; header refresh only runs previews. After **Clean up** finishes, the items Mole reports as deleted and the space freed are shown first, and the list is scanned again. Caches that apps rebuild while running come back soon, and items Mole protects are not deleted. The Trash and other apps’ data can only be deleted when this app has Full Disk Access; without it, a notice with a button to the settings is shown (restart the app after granting it). On timeout or app exit, the app terminates its own process group, not unrelated Terminal sessions.
- **App removal (macOS)** — **Remove…** opens a confirmation; it does not delete immediately. Mole lists the apps and related data that matches each app's exact bundle ID. Related items are unchecked by default. Direct `/Applications` and `~/Applications` installations are checked, as are one-hop absolute shortcuts from those locations to `/Volumes/<mount>/APPS/<name>.app` on a writable local APFS volume. The confirmation shows the shortcut and real bundle separately. The shortcut moves first, then the bundle, then only the related items you tick. Results are reported per item: a moved shortcut does not mean the app was removed, and an unknown result is not success. Like Mole, a running app is quit before it is moved, an administrator-owned app in `/Applications` asks for the macOS administrator password, and an app the direct move cannot take is retried through Finder. This app itself, macOS system apps, and protected, changed or unverifiable targets are refused. If a live process's relationship to the target cannot be verified, removal stays blocked and its PID is shown; quit the owning app normally and scan again. There is no automatic retry, rollback or permanent-delete fallback.
- 📶 **Internet speed test (macOS 12+)** — measures download, upload and idle latency against Apple's test servers with the built-in `networkQuality`. It only runs when you press Start test, sits in Tools › Status, shows download and upload speed live on two dials during the roughly 20-second run, uses a few hundred MB of data, and can be cancelled.
- 🌞 **Screen brightness (macOS-specific)** — hardware-level control for connected displays: DDC/CI for externals (HDMI/DisplayPort/USB-C), IOKit backlight for built-in Mac panels where available. On newer supported Macs where direct IOKit access is unavailable, it uses Control Center accessibility automation. External DDC capabilities vary by hardware; both built-in paths are macOS-only.
- 🔌 **Display power (macOS-specific)** — Lunar-style BlackOut: disconnect the external from WindowServer so macOS stops driving it (USB/charging stay alive). Not mirroring. DDC panels also get backlight and contrast pulled to 0 first. DDC standby is not used; some panels take it into a sleep this app cannot reverse.
- 🎚️ **One slider for all** — move every display at once, or adjust each on its own
- 🔍 **Honest readouts** — a monitor that won't report brightness over DDC still adjusts; it just shows —
- 📊 **System status** — system CPU, memory, and system disk, plus SoC die temperature on macOS (Apple Silicon) read through unprivileged AppleVendor sensors; shown as unavailable on Windows or whenever no trustworthy sensor is present
- 📈 **Last hour and top apps** — small graphs for CPU, GPU, memory, temperature and network, plus the five apps using the most CPU and memory. History builds up while the Tools tab is open, and also with the window closed if a menu bar readout or alert is on
- 🔔 **Menu bar readout and alerts** — one figure (CPU, memory, GPU or temperature) next to the menu bar icon on macOS, and notifications for CPU overload, low memory, high temperature, low disk space and low battery. Turned on in Settings → System monitor; only while one is on does the app measure every 5 seconds with the window closed
- 🖥️ **LAN screen sharing & remote control (Tools › Remote)** — share your screen and control another macOS or Windows machine on the same local network over TLS 1.3 (UDP 47830 discovery, TCP 47831 stream, IPv4 only, one active session at a time). First-time pairing uses a one-time 6-digit PIN (SPAKE2) and optionally remembers the peer in local `remote-trusted.json` (`0600`) for one-click reconnects and optional auto-approve (off by default). Includes a single persisted **Sync clipboard** toggle (off by default; received text is never added to history or Windows Win+V / cloud clipboard), always-visible floating indicator, tray disconnect, and emergency kill chord (`Ctrl+Opt+Shift+Esc` macOS / `Ctrl+Alt+Shift+Esc` Windows). Host mode requires **macOS 12.3+** (Screen Recording + Accessibility for control; Local Network permission may need re-granting after ad-hoc updates — manual `IP:port` works as fallback) or **Windows 10 1703+** (Windows N/KN editions require the Media Feature Pack; allow Defender Firewall on **Private networks only**).
- ⌨️ **Keyboard-friendly** — sliders commit on release, so one drag is one command
### Providers
- 🌐 **OpenRouter BYOK** — searchable combobox over 360+ models, automatic fallback model retry
- 🟩 **NVIDIA** — models hosted on build.nvidia.com (DeepSeek, Kimi, Nemotron …) with an `nvapi-` key
- 🧠 **Z.AI (GLM)** — GLM models on the pay-as-you-go API or the GLM Coding Plan endpoint; each provider keeps its own key in the Keychain
- 🔐 **Account sign-in (OAuth)** — sign in with your Claude, Codex, Gemini, Grok, or Cursor account in the browser
- 🔧 **Custom endpoint** — any OpenAI-compatible base URL (self-hosted, vLLM, LM Studio…)

### Window / UX
- 📐 **Compact horizontal mode** — 720×240 side-by-side layout, designed to stay open all day
- 🪟 **Window size toggle** — flip between compact and normal (480×580) from the header
- 📌 **Pin window** — disable auto-hide when you want it open
- 📋 **Clipboard auto-fill** — copy text anywhere → press `⌃⌥⌘S` on macOS or `Ctrl+Alt+Shift+S` on Windows → it lands in the input
- 🕘 **History** — searchable, pin entries to keep them forever
- 💰 **Usage tracking** — daily / monthly tokens and cost (USD)
- 🌓 **Light / dark / system** — auto-follows OS theme
- 🌍 **8 UI languages** — auto-detected from system locale
- 🔒 **System credential storage** — macOS Keychain or Windows Credential Manager; never plaintext
- 🆕 **Release check** — once a day the gear marks a newer GitHub release and links to its page, checksums included. Nothing is ever installed behind you: the installers are ad-hoc signed (macOS) and unsigned (Windows), so the download stays a deliberate act.

## System requirements

- **macOS 11.0 (Big Sur) or later on Apple Silicon (aarch64)**
- **Windows 10 or 11 on x64**
- An OpenRouter API key — get one at [openrouter.ai/keys](https://openrouter.ai/keys)

## Install

### v0.5.0 prebuilt installers (recommended)

Download only from the [official GitHub Release](https://github.com/jaybeyond/sayknow-kit/releases), and verify the matching file in `SHA256SUMS.txt`.

**macOS (Apple Silicon):** Download `SayKnow-Kit_0.5.0_aarch64.dmg`, open it, and drag `SayKnow Kit.app` into `/Applications`. The v0.5.0 app has an **ad-hoc signature only**—no Developer ID or notarization—so Gatekeeper warnings are expected. macOS 13 and newer no longer accept the right-click bypass: open the app once, then go to **System Settings → Privacy & Security → Open Anyway**. Or clear the quarantine flag yourself:

```bash
xattr -dr com.apple.quarantine "/Applications/SayKnow Kit.app"
```

If macOS keeps asking for Accessibility after you allowed it, the stored entry no longer matches the updated ad-hoc signature. Reset it and restart the app:

```bash
tccutil reset Accessibility com.sayknow.app
```

Always move the app to `/Applications` first. Launched from the DMG or Downloads, macOS runs it from a randomized read-only copy where Accessibility permission for built-in brightness can never be stored.

**Windows (x64):** Download `SayKnow-Kit_0.5.0_x64-setup.exe` (NSIS) or `SayKnow-Kit_0.5.0_x64_en-US.msi`, run it, and follow the prompts. The installers are **unsigned**; Windows SmartScreen warnings are expected. Choose **More info → Run anyway** only after checking the official Release and `SHA256SUMS.txt`.

### Uninstall

- **macOS:** Quit SayKnow Kit, then remove `SayKnow Kit.app` from `/Applications`.
- **Windows:** Settings → Apps → Installed apps → SayKnow Kit → Uninstall (or use the uninstaller in the installation folder).

### Build from source

```bash
git clone https://github.com/jaybeyond/sayknow-kit.git
cd sayknow-kit
pnpm install
pnpm tauri build
```

## Usage

### First run

1. A small icon appears in the menu bar (next to the clock / Wi-Fi) on macOS, or in the system tray on Windows. The app is **not in the Dock / taskbar** by design.
2. Click the tray icon → enter your OpenRouter API key → **Connect & start**.
3. The key is saved into system credential storage (macOS Keychain or Windows Credential Manager) automatically — you won't be asked again.

### Daily flow

1. Click the tray icon or press `⌃⌥⌘S` on macOS, or `Ctrl+Alt+Shift+S` on Windows, to open the popover. Right-click the icon to quit.
2. Pick source / target language (or leave source on **Auto-detect**).
3. Type. After ~1.5s of inactivity, the translation appears below.
4. Click 📋 to copy.

### Refine

Tweak the tone or style after translation:
- Presets: **Polite / Casual / Shorter / Business / Literal**
- ✨ **Custom prompt** — anything you want, e.g. *"warmer tone"*

### Shortcuts

| Shortcut | Action |
|---|---|
| `⌃⌥⌘S` (macOS) | Toggle the popover (global) |
| `Ctrl+Alt+Shift+S` (Windows) | Toggle the popover (global) |
| `⌃⌥⌘1`–`⌃⌥⌘4` (macOS) / `Ctrl+Alt+Shift+1`–`4` (Windows) | Open straight on Translate / Chat / Clipboard / Tools (global) |
| `⌃⌥⌘M` (macOS) / `Ctrl+Alt+Shift+M` (Windows) | Write a new memo from anywhere (global) |
| `⌘1`–`⌘4` (macOS) / `Ctrl+1`–`4` (Windows) | Switch tabs |
| `⌘/` (macOS) / `Ctrl+/` (Windows) | Every shortcut — Settings → Shortcuts |
| `⌘⏎` (macOS) | Translate immediately (manual mode) |
| `Ctrl+Enter` (Windows) | Translate immediately (manual mode) |

### Settings (separate window)

Click ⚙️ in the popover → **Settings** opens a full window with a sidebar:
- **General** — auto/manual mode, clipboard auto-fill, pin, theme, app language
- **Shortcuts** — every shortcut, grouped by where it works; flags any global key another app already owns
- **Connection** — primary model, fallback model, sign out
- **Glossary** — term pairs ("backend team" → "Backend Team")
- **System prompt** — edit translate / refine prompts (variables: `{from}`, `{to}`, `{glossary}`)
- **Usage** — daily / monthly tokens and cost
- **System monitor** — menu bar readout, alerts
- **About** — version, GitHub, OpenRouter

### Clipboard auto-fill

In **Settings → General**, enable clipboard auto-fill for `⌃⌥⌘S` on macOS or `Ctrl+Alt+Shift+S` on Windows. Then:
1. Select text in any app → `⌘C` on macOS or `Ctrl+C` on Windows
2. Press `⌃⌥⌘S` on macOS or `Ctrl+Alt+Shift+S` on Windows → SayKnow Kit opens with that text already in the input
3. In auto mode, it translates 1.5s later

## Security

Your OpenRouter key is a **billable credential**, so SayKnow Kit never stores it in plaintext. It uses the operating system's credential store:

- macOS **Keychain** (`com.sayknow.app`)
- Windows **Credential Manager**

Download installers only from the official GitHub Release and verify `SHA256SUMS.txt`. The v0.5.0 macOS app is ad-hoc signed without Developer ID or notarization; Windows installers are unsigned without Authenticode. Gatekeeper and SmartScreen warnings are expected.

## Development

```bash
# Prerequisites
node -v   # v20+
pnpm -v   # v9+
# Rust toolchain
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
# Xcode CLT
xcode-select --install
```

```bash
pnpm install
pnpm tauri dev      # dev server + window with HMR
pnpm tauri build    # production .app + .dmg
```

## Tech stack

| Area | Tech |
|---|---|
| Framework | Tauri 2 + Vite 8 + React 19 |
| Languages | TypeScript (strict) + Rust |
| Styling | Tailwind v4 + shadcn/ui |
| Icons | Lucide React |
| Storage | localStorage + system credential storage (macOS Keychain / Windows Credential Manager) |
| Tauri plugins | `positioner`, `global-shortcut`, `clipboard-manager`, `opener`, `http`, `log` |
| External API | OpenRouter / NVIDIA / Z.AI / OAuth (Claude, Codex, Gemini, Grok, Cursor) / any OpenAI-compatible endpoint |

## What's new

### Features
- **Chat tab** — multi-conversation with regenerate / edit / copy / stop per message
- **Multi-provider** — switch between OpenRouter, NVIDIA, Z.AI, account sign-in (OAuth), and Custom endpoints in one place
- **Compact horizontal mode** — 720×240 side-by-side layout, designed for keep-on-screen use
- **Window size toggle** — header button flips compact ↔ normal instantly

### Improvements / fixes
- Suppressed macOS "Reopen windows?" dialog (`NSQuitAlwaysKeepsWindows=false`, `LSUIElement=true`)
- Fixed `SIGABRT` crash when `move_window(TrayCenter)` was called before the positioner cached the tray rect
- Restoring a history entry no longer re-fires the auto-translate
- Pinned window no longer hides its body content after focus loss
- Native Chinese labels (`简体中文 / 繁體中文`)
- API-key label now reflects the active provider
- Filled in 43 missing keys across the 8 locales (~250 strings)
- Routed localhost `fetch` through `tauri-plugin-http` to bypass WebKit CORS

## Roadmap

- [ ] System-wide text selection → hotkey → instant translate
- [ ] Favorite phrases / pins
- [ ] Launch at login
- [x] Windows support (released x64 support)
- [ ] Apple code-signing + notarization
- [ ] OCR (screenshot region translate)
- [ ] Direct local-LLM adapters (Ollama, LM Studio)
- [ ] Model recommendation / side-by-side compare

## Contributing

PRs welcome. For larger changes, please open an issue first to discuss.

## License

[MIT](LICENSE)
