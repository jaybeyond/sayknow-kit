<div align="center">

<img src="public/sayo-logo.png" alt="Sayo, das Oktopus-Maskottchen von SayKnow Kit" width="180" />

# SayKnow Kit

**KI-Kit in der Menüleiste — Übersetzen, Chat und Zwischenablage in einem Popover.**

`say` (sagen) + `know` (wissen) — sag's, er versteht.

[한국어](README.ko.md) · [English](README.md) · [日本語](README.ja.md) · [中文](README.zh.md) · [Español](README.es.md) · [Français](README.fr.md) · **Deutsch** · [Tiếng Việt](README.vi.md)

[![macOS](https://img.shields.io/badge/macOS-11.0%2B-black?logo=apple)](https://www.apple.com/macos/) · [![Windows](https://img.shields.io/badge/Windows-10%2F11-blue?logo=windows)](https://www.microsoft.com/windows/)
[![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black)](https://tauri.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

## Übersicht

SayKnow Kit läuft auf macOS und Windows: Es erscheint in der **macOS-Menüleiste** oder im **Windows-Infobereich**. Ein Tastenkürzel öffnet ein kleines Fenster mit den drei Werkzeugen für den Alltag: **Übersetzen**, **Chat** und **Zwischenablage-Verlauf**.

**Mehrere Anbieter** im selben Fenster: OpenRouter, NVIDIA, Z.AI, Anmeldung mit Claude, Codex, Gemini, Grok oder Cursor sowie jeder OpenAI-kompatible Custom-Endpoint. Schon OpenRouter allein bringt Zugriff auf über 360 Modelle (GPT-4o, Claude, Gemini, Llama, ...) mit nur einem Schlüssel.

## Funktionen

- 🌞 **Werkzeuge-Tab** — unter macOS steuert die App die Helligkeit (DDC/CI für externe Displays; IOKit für die integrierte Hintergrundbeleuchtung, sofern unterstützt). Auf neueren unterstützten Macs, auf denen IOKit nicht verfügbar ist, wird die Bedienungshilfe-Automatisierung des Control Centers verwendet. IOKit und diese Automatisierung sind macOS-spezifisch; DDC-Funktionen hängen von der Hardware ab.
- 📊 **Systemstatus** — CPU, Arbeitsspeicher und Systemdatenträger; unter macOS (Apple Silicon) zusätzlich die SoC-Temperatur, gelesen über Sensoren ohne erhöhte Rechte. Unter Windows und ohne verlässlichen Sensor bleibt sie „nicht verfügbar“.
- 📈 **Letzte Stunde und Top-Apps** — kleine Diagramme für CPU, GPU, Speicher, Temperatur und Netzwerk sowie die fünf Apps mit der höchsten CPU- und Speicherlast. Der Verlauf füllt sich, solange der Werkzeuge-Tab offen ist, und bei aktiver Anzeige oder Warnung auch bei geschlossenem Fenster
- 🔔 **Menüleistenanzeige und Warnungen** — ein Wert (CPU, Speicher, GPU oder Temperatur) neben dem Menüleistensymbol unter macOS und Mitteilungen bei CPU-Überlast, wenig Speicher, hoher Temperatur, wenig Speicherplatz und schwachem Akku. Einschalten unter Einstellungen → Systemmonitor; nur solange etwas davon aktiv ist, misst die App bei geschlossenem Fenster alle 5 Sekunden
- 📊 **Verbrauch (im Werkzeuge-Tab)** — Claude Code, Codex und SayKnow CLI, gelesen aus den Sitzungsprotokollen, die sie ohnehin lokal schreiben. Zeigt den 5-Stunden-Abrechnungsblock (Restzeit, Verbrauchsrate) sowie die von der CLI aufgezeichneten echten 5-Stunden- und Wochenwerte samt Reset-Zeit. Ein bereits zurückgesetztes Fenster wird durchgestrichen und nie als aktueller Stand gezeigt. Ohne Netzwerk und ohne zusätzliche Anmeldung
- 🧮 **Limits der Claude-App** — liest ohne Einrichtung die 5-Stunden- und Wochenlimits, die die Claude-Desktop-App aufzeichnet. Nur das Konto, mit dem Claude Code angemeldet ist, wird verwendet; Reset-Zeiten sind aus dem Verlauf geschätzt und als ungefähr gekennzeichnet
- 📋 **Zwischenablage-Tab** — im Hintergrund erfasster Verlauf, durchsuchbar über Text und Notizen, mit selbst geschriebenen Memos im selben Verlauf, Anheften, Senden an die Übersetzung und zweistufigem Löschen. Leeres, OTP-artige Strings und PEM-Schlüsselblöcke werden nie gespeichert. Was ein Passwortmanager als nicht aufzuzeichnen markiert (macOS sowie Windows-Datenschutzformate), wird weder gelesen noch synchronisiert
- 🖥️ **LAN-Bildschirmfreigabe & Fernsteuerung (Werkzeuge › Fern)** — macOS- und Windows-Geräte im selben lokalen Netzwerk per TLS 1.3 teilen und steuern (UDP 47830, TCP 47831, nur IPv4, maximal eine aktive Sitzung). Erstkopplung per einmaliger 6-stelliger PIN (SPAKE2), optional lokal in `remote-trusted.json` (`0600`) gespeichert für 1-Klick-Wiederverbindung und optionale automatische Freigabe (standardmäßig aus). Ein persistenter Schalter für Zwischenablage-Sync (standardmäßig aus; empfangener Text landet weder im Verlauf noch in Win+V), dauerhafte Statusleiste, Tray-Trennen und Not-Aus-Kurzbefehl (`Ctrl+Opt+Shift+Esc` / `Ctrl+Alt+Shift+Esc`). Host-Modus erfordert macOS 12.3+ (Bildschirmaufnahme, Bedienungshilfen, Lokales Netzwerk) oder Windows 10 1703+ (Windows N/KN benötigt das Media Feature Pack; Firewall nur für private Netzwerke erlauben)
- 💬 **Chat-Tab (Standard & Coding-Modus)** — leichtes Q&A im selben Fenster, Multi-Konversation und Aktionen pro Nachricht; wechsle direkt in den Einstellungen oder im Zahnrad-Dropdown (`⚙️`) der Tableiste in den lokalen Sayknow-CLI (`skc`)-Coding-Agent-Modus mit Ordnerauswahl, Inline-Diffs, Bash, `/skill:`, Freigaben und 1-Klick-Installation für `skc`. Die Modellauswahl mit Anbieter-Leiste erlaubt Modellsuche, Einstellung der Denkstufe und direkte Anmeldung neuer Anbieter (OAuth oder API-Schlüssel) direkt im Menü; Dateien und Bilder lassen sich per Drag & Drop, Einfügen oder Büroklammer-Button anhängen
- 🤖 **Mehrere Anbieter** — OpenRouter / NVIDIA / Z.AI / OAuth-Anmeldung / beliebiger OpenAI-kompatibler Endpoint
- 📐 **Kompakter Horizontalmodus** — 720×240 nebeneinander, fürs Dauerhaft-Offenhalten gedacht
- 🪟 **Fenstergröße umschalten** — Kompakt ↔ Normal direkt im Header
- ⚡ **Auto-Übersetzung** — 1,5 s nach Tippen-Stopp
- ⌨️ **Manueller Modus** — nur mit `⌘⏎` (macOS), `Ctrl+Enter` (Windows) oder dem Übersetzen-Button
- 🪄 **Verfeinern** — Förmlich / Casual / Kürzer / Geschäftlich / Wörtlich + freier Prompt
- 🌐 **OpenRouter BYOK** — durchsuchbare Combobox mit 360+ Modellen
- 🟩 **NVIDIA** — auf build.nvidia.com gehostete Modelle (DeepSeek, Kimi, Nemotron …), `nvapi-`-Key
- 🧠 **Z.AI (GLM)** — GLM über die nutzungsbasierte API oder den GLM Coding Plan; jeder Anbieter behält seinen eigenen Key
- 🔁 **Fallback-Modell** — OpenRouter wechselt automatisch
- ⏹ **Stopp** — laufenden Aufruf abbrechen
- 📋 **Zwischenablage automatisch** — `⌃⌥⌘S` (macOS) / `Ctrl+Alt+Shift+S` (Windows) füllt das Eingabefeld
- 🕘 **Verlauf** — durchsuchbar, anheften möglich
- 📌 **Fenster anheften** — Auto-Hide deaktivieren
- 📚 **Glossar** — konsistente Übersetzung von Eigennamen
- ✏️ **System-Prompt anpassbar**
- 💰 **Verbrauch** — Tokens und Kosten pro Tag/Monat
- 🌓 **Hell / dunkel / System**
- 🌍 **8 UI-Sprachen** — automatische Erkennung
- 🔄 **36 Übersetzungssprachen**
- 🔒 **Sicherer Speicher** — Anmeldedaten im System-Credential-Speicher (macOS Keychain / Windows Credential Manager)
- 🧹 **In-App-Bereinigung (macOS)** — benötigt Mole **1.38.1**, dessen nicht interaktives Verhalten ohne Authentifizierung geprüft wurde. Kein externes Terminal, keine Login-Shell: eine Aufgabe nach der anderen mit Benutzerrechten, Aufgaben mit Administratorrechten werden übersprungen. Andere Versionen werden abgelehnt, bis sie geprüft sind. Die Vorschau löscht nichts (Mole schreibt ggf. seinen eigenen Bericht). Die echte Bereinigung ändert Dateien und Einstellungen. Bei Timeout oder Beenden wird nur die eigene Prozessgruppe beendet.
- 🗑️ **App-Entfernung (macOS)** — listet Apps über Mole und zeigt die zugehörigen Daten mit exakt passender Bundle-ID (Caches, Einstellungen, gespeicherter Zustand, WebKit, Application Support). Nur die App und die von Ihnen markierten Daten kommen in den Papierkorb; standardmäßig ist nichts markiert. Laufende, System- und geschützte Apps werden abgelehnt, endgültig gelöscht wird nichts.
- 📶 **Internet-Geschwindigkeitstest (macOS 12+)** — misst Download, Upload und Latenz im Leerlauf gegen Apples Testserver mit dem in macOS enthaltenen `networkQuality`. Er läuft nur auf Knopfdruck, liegt unter Werkzeuge › Status, zeigt Download und Upload während der etwa 20 Sekunden live auf zwei Anzeigen, verbraucht einige hundert MB und lässt sich abbrechen.
- 🆕 **Update-Prüfung** — einmal täglich fragt die App das neueste GitHub-Release ab, markiert das Zahnrad und verlinkt die Seite samt Prüfsummen. Es wird nichts heimlich installiert: macOS ad hoc signiert, Windows unsigniert — der Download bleibt eine bewusste Entscheidung.

## Anforderungen

- macOS 11.0 (Big Sur) oder neuer auf Apple Silicon (aarch64)
- Windows 10/11 x64
- OpenRouter API-Key — [openrouter.ai/keys](https://openrouter.ai/keys)

## Installation

### macOS — DMG

1. Lade das macOS-aarch64-DMG vom [offiziellen GitHub-Release](https://github.com/jaybeyond/sayknow-kit/releases) herunter.
2. Öffne das DMG und ziehe SayKnow Kit.app nach `/Applications`.
3. Die v0.5.0-App ist nur **ad hoc** signiert, ohne Developer ID oder Notarisierung; Gatekeeper-Warnungen sind zu erwarten.
4. macOS 13+ akzeptiert den Rechtsklick-Trick nicht mehr: einmal starten, dann **Systemeinstellungen → Datenschutz & Sicherheit → Dennoch öffnen**. Alternativ `xattr -dr com.apple.quarantine "/Applications/SayKnow Kit.app"`. Aus dem DMG heraus gestartet, läuft die App aus einer zufälligen Nur-Lese-Kopie, in der die Bedienungshilfen-Berechtigung nie gespeichert wird. Fragt macOS trotz Erlaubnis weiter nach Bedienungshilfen, passt der gespeicherte Eintrag nicht mehr zur aktualisierten Ad-hoc-Signatur: `tccutil reset Accessibility com.sayknow.app` ausführen und die App neu starten.
5. Prüfe vor dem Öffnen die veröffentlichte `SHA256SUMS.txt`.

### Windows — EXE oder MSI

1. Lade den x64-NSIS-Installer (`.exe`) oder den x64-MSI-Installer (`.msi`) ausschließlich vom offiziellen GitHub-Release.
2. Windows SmartScreen kann warnen, da v0.5.0 unsigniert ist; das ist erwartbar. Kein Authenticode.
3. Prüfe `SHA256SUMS.txt` und führe den Installationsassistenten aus.
4. Deinstallation: **Einstellungen → Apps → Installierte Apps → SayKnow Kit → Deinstallieren**.

Unter macOS zum Deinstallieren SayKnow Kit.app aus `/Applications` löschen und bei Bedarf die Keychain-Daten entfernen.

Lade ausschließlich vom [offiziellen GitHub-Release](https://github.com/jaybeyond/sayknow-kit/releases).

### Option 2 — Aus dem Quellcode bauen

```bash
git clone https://github.com/jaybeyond/sayknow-kit.git
cd sayknow-kit
pnpm install
pnpm tauri build
```

## Nutzung

1. Ein Symbol erscheint in der macOS-Menüleiste oder im Windows-Infobereich und bleibt dort verfügbar.
2. Klicke auf das Symbol → OpenRouter API-Key eingeben → **Verbinden & starten**. Der Schlüssel wird im System-Credential-Speicher abgelegt.
3. Symbol anklicken oder `⌃⌥⌘S` (macOS) / `Ctrl+Alt+Shift+S` (Windows) drücken, um das Fenster zu öffnen → tippen → Auto-Übersetzung nach 1,5 s. Rechtsklick auf das Symbol beendet die App.

### Tastenkürzel

| Kürzel | Aktion |
|---|---|
| `⌃⌥⌘S` (macOS) | Fenster global öffnen/schließen |
| `Ctrl+Alt+Shift+S` (Windows) | Fenster global öffnen/schließen |
| `⌃⌥⌘1`–`⌃⌥⌘4` (macOS) / `Ctrl+Alt+Shift+1`–`4` (Windows) | Direkt mit Übersetzen / Chat / Zwischenablage / Werkzeugen öffnen (global) |
| `⌃⌥⌘M` (macOS) / `Ctrl+Alt+Shift+M` (Windows) | Von überall ein neues Memo (global) |
| `⌘1`–`⌘4` (macOS) / `Ctrl+1`–`4` (Windows) | Tab wechseln |
| `⌘/` (macOS) / `Ctrl+/` (Windows) | Alle Tastenkürzel — Einstellungen → Tastenkürzel |
| `⌘⏎` (macOS) / `Ctrl+Enter` (Windows) | Sofort übersetzen (manueller Modus) |

### Einstellungen (separates Fenster)

⚙️ → **Einstellungen** öffnet ein Fenster mit Seitenleiste:
- **Allgemein** — Modus, Zwischenablage, Anheften, Theme, App-Sprache
- **Tastenkürzel** — alle Kürzel nach Einsatzort, markiert globale Tasten, die eine andere App belegt
- **Verbindung** — Haupt-/Fallback-Modell, Abmelden
- **Glossar** — Begriffspaare
- **System-Prompt** — Übersetzen/Verfeinern-Prompts editieren
- **Verbrauch** — Tokens und Kosten
- **Über**

## Sicherheit

Der OpenRouter-Key ist abrechnungsrelevant und wird ausschließlich im sicheren System-Speicher abgelegt:

- macOS **Keychain** und Windows **Credential Manager**
- Nie im Klartext und nicht aus dem Login-Passwort abgeleitet
- Nur vom offiziellen GitHub-Release laden und `SHA256SUMS.txt` prüfen
- Die macOS-App v0.5.0 ist ad hoc signiert, ohne Developer ID oder Notarisierung; die Windows-Installer haben keine Authenticode-Signatur. Gatekeeper- und SmartScreen-Warnungen sind zu erwarten.

## Lizenz

[MIT](LICENSE) — Details im [englischen README](README.md)
