<div align="center">

<img src="public/sayo-logo.png" alt="SayKnow Kitのタコマスコット Sayo" width="180" />

# SayKnow Kit

**クロスプラットフォームAIキット — macOSメニューバーとWindowsトレイで翻訳・チャット・クリップボードを1つのポップオーバーに。**

`say`(話す) + `know`(知る) — 言えばすぐに伝わる。

[한국어](README.ko.md) · [English](README.md) · **日本語** · [中文](README.zh.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Tiếng Việt](README.vi.md)

[![macOS](https://img.shields.io/badge/macOS-11%2B-black?logo=apple)](https://www.apple.com/macos/) [![Windows](https://img.shields.io/badge/Windows-10%2F11-blue?logo=windows)](https://www.microsoft.com/windows)
[![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black)](https://tauri.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

## 概要

SayKnow Kit は **macOS のメニューバーまたはWindowsのシステムトレイ**に常駐する AI キットです。ショートカット一つでポップオーバーが開き、毎日使う 3 つの道具がそこに揃っています — **翻訳**(タイピングが止まると自動実行)、**チャット**、**クリップボード履歴**。

**OpenRouter**・**NVIDIA**・**Z.AI**・**Custom エンドポイント**に加え、**Claude・Codex・Gemini・Grok・Cursor のアカウントログイン**も同じ画面から切り替えられます。OpenRouter 単体でも GPT-4o, Claude, Gemini, Llama など 360 種類以上のモデルをキー一つで利用可能。

## 主な機能

- 🌞 **ツールタブ（macOS専用表示機能）** — 外部ディスプレイは DDC/CI、対応Macの内蔵パネルは IOKit バックライトで明るさを制御。外部DDCの機能はハードウェアにより異なります。IOKitへ直接アクセスできない新しい対応Macでは、macOSのコントロールセンターのアクセシビリティUIを自動操作します。いずれの内蔵ディスプレイ経路もmacOS専用です。
- 📊 **システムステータス** — システムCPU・メモリ・システムディスクに加え、macOS（Apple Silicon）では権限昇格なしで読み取るSoCダイ温度を表示。Windowsや信頼できるセンサーを読めない場合は利用不可と表示
- 📈 **直近 1 時間のグラフ・上位アプリ** — CPU・GPU・メモリ・温度・ネットワークの小さなグラフと、CPU とメモリを多く使うアプリ上位 5 件を表示。記録はツールタブを開いている間に溜まり、メニューバー表示か警告通知をオンにするとウインドウを閉じている間も溜まる
- 🔔 **メニューバー表示・警告通知** — メニューバーのアイコン横に CPU・メモリ・GPU・温度のいずれかを表示（macOS）し、CPU 高負荷・メモリ不足・高温・ディスク不足・バッテリー低下を通知。設定 → システムモニタでオンにし、オンの間だけウインドウを閉じていても 5 秒ごとに計測
- 📊 **エージェント使用量（ツールタブ内）** — Claude Code / Codex / SayKnow CLI がローカルに残すセッションログを直接読み取り。5 時間の課金ブロック(残り時間・消費レート)と、CLI が記録した 5 時間・週間の実際の使用率をリセット時刻付きで表示。リセット済みのウィンドウは取り消し線で明示し、現在値としては描画しない。通信も追加ログインも不要
- 🧮 **Claude アプリの上限** — Claude デスクトップアプリが記録する 5 時間・週間の上限を設定なしで読み取り。Claude Code と同じアカウントの記録のみ使用し、リセット時刻は記録からの推定値として「約」付きで表示
- 📋 **クリップボード履歴タブ** — コピー内容をバックグラウンド収集。直接書けるメモも同じ一覧に表示。本文と注釈を横断検索、ピン留め、翻訳タブへ送信、2 段階の削除。空文字・OTP 形式・PEM 鍵ブロックは保存対象外。パスワード管理アプリが「記録しない」と印を付けたコピー（macOS および Windows プライバシー形式）は読み取り・同期しません
- 🖥️ **LAN 画面共有＆リモート操作（ツール › リモート）** — 同一ローカルネットワーク上の macOS / Windows 間で TLS 1.3 画面共有・操作（UDP 47830 検出・TCP 47831・IPv4・同時 1 セッション）。初回は 6 桁ワンタイム PIN（SPAKE2）でペアリングし、`remote-trusted.json`（`0600`）に信頼済みデバイスとして保存すれば 1 クリック再接続・自動承認（既定オフ）が可能。クリップボード同期トグル（既定オフ・受信内容は履歴や Win+V に非保存）、常時表示インジケーター、トレイ切断、緊急切断ショートカット（`Ctrl+Opt+Shift+Esc` / `Ctrl+Alt+Shift+Esc`）付き。ホスト機能には macOS 12.3+（画面収録・アクセシビリティ・ローカルネットワーク権限）または Windows 10 1703+（N/KN 版は Media Feature Pack、ファイアウォールはプライベートネットワークのみ許可）が必要です
- 💬 **チャットタブ（通常・コーディングモード）** — 同じウィンドウで軽い Q&A、マルチ会話サイドバー、再生成 / 編集 / コピー / 停止。設定または上部タブの設定ドロップダウン（`⚙️`）からローカル Sayknow-CLI (`skc`) コーディングエージェントモード（作業フォルダ選択・インライン Diff・bash・`/skill:`・権限承認）へ即切替でき、`skc` のワンクリック導入にも対応。プロバイダーレール付きモデルピッカーでモデル検索・推論強度調整・プロバイダーの直接ログイン（OAuth / API キー）ができ、入力欄へのドラッグ＆ドロップ・貼り付け・クリップボタンでファイルや画像を添付して送信可能
- 🤖 **マルチプロバイダー** — OpenRouter / NVIDIA / Z.AI / アカウントログイン（OAuth） / Custom OpenAI 互換エンドポイント
- 📐 **コンパクト横並びモード** — 720×240 の左右分割レイアウト、常時表示向け
- 🪟 **ウィンドウサイズ切替** — ヘッダーからコンパクト ↔ ノーマル即時切替
- ⚡ **自動翻訳** — タイピング停止 1.5 秒後に翻訳
- ⌨️ **手動モード** — macOSでは `⌘⏎`、Windowsでは `Ctrl+Enter`、または翻訳ボタン押下時のみ呼び出し(コスト節約)
- 🪄 **再翻訳** — 丁寧 / カジュアル / 短く / ビジネス / 直訳 + 自由プロンプト
- 🌐 **OpenRouter BYOK** — 360 種類以上のモデルを検索可能
- 🟩 **NVIDIA** — build.nvidia.com のモデル(DeepSeek・Kimi・Nemotron など)、`nvapi-` キー
- 🧠 **Z.AI (GLM)** — 従量課金 API または GLM Coding Plan で GLM を利用。キーはプロバイダーごとに保存
- 🔁 **フォールバックモデル** — メインモデル失敗時に自動切り替え
- ⏹ **停止** — 進行中の呼び出しを即座に中止
- 📋 **クリップボード自動取得** — macOSでは `⌃⌥⌘S`、Windowsでは `Ctrl+Alt+Shift+S` で開く時、他アプリでコピーしたテキストを自動入力
- 🕘 **翻訳履歴** — 検索可能、ピン留めで永久保存
- 📌 **ウィンドウのピン留め** — 自動非表示を無効化
- 📚 **用語集**(Glossary)— 会社名・固有名詞の一貫翻訳
- ✏️ **システムプロンプトのカスタマイズ**
- 💰 **使用量トラッキング** — 日次/月次 トークンとコスト
- 🌓 **ダーク/ライト/システム** — OS テーマ自動追従
- 🌍 **8 つの UI 言語** — システム言語自動検出
- 🔄 **36 の翻訳言語**
- 🔒 **システムの認証情報ストレージ** — macOS Keychain / Windows Credential Manager にAPIキーを保存（平文では保存しません）
- 🧹 **アプリ内クリーンアップ（macOS）** — 非対話・認証なしの動作を検証済みの Mole **1.38.1** が必要です。外部の Terminal やログインシェルは使わず、ユーザー権限で一度に1つずつ実行し、管理者権限が必要な処理はスキップします。検証していない他バージョンは実行を拒否します。プレビューは削除しません（Mole 自身のレポート書き込みは行われます）。実際のクリーンアップ/最適化はユーザーのファイルと設定を変更します。タイムアウトやアプリ終了時は、アプリが起動したプロセスグループだけを終了します。
- 🗑️ **アプリの削除（macOS）** — Mole でアプリ一覧を取得し、バンドル ID が完全に一致する関連データ（キャッシュ・設定・保存された状態・WebKit・Application Support）を表示します。アプリ本体と、選択した関連項目だけをゴミ箱へ移動します（既定ではどれも選択されていません）。実行中・システム・保護対象のアプリは拒否し、完全削除は行いません。
- 📶 **インターネット速度測定（macOS 12 以降）** — macOS 標準の `networkQuality` で、Apple の測定サーバーまでのダウンロード・アップロード速度と遅延を測ります。「測定開始」を押したときだけ実行され、ツール › 状態タブにあり、約20秒の測定中はダウンロード・アップロード速度をメーターでリアルタイム表示します。数百 MB のデータを使い、途中で取り消せます。
- 🆕 **新バージョンの確認** — 1日1回 GitHub の最新リリースを確認し、歯車にドットを表示してチェックサム付きのリリースページへ案内します。裏で勝手にインストールはしません。macOS はアドホック署名、Windows は未署名のため、ダウンロードは利用者の明示的な操作のままにしています。

## システム要件

- **macOS 11.0 (Big Sur)以降（Apple Silicon / aarch64）**
- **Windows 10 / 11（x64）**
- OpenRouter API キー — [openrouter.ai/keys](https://openrouter.ai/keys) で発行

## インストール

### v0.5.0 公式インストーラー（推奨）

[公式GitHub Release](https://github.com/jaybeyond/sayknow-kit/releases) からのみダウンロードし、`SHA256SUMS.txt` で検証してください。

**macOS（Apple Silicon）:** `SayKnow-Kit_0.5.0_aarch64.dmg` を開き、アプリを `/Applications` へドラッグします。v0.5.0アプリは**アドホック署名のみ**で、Developer IDもnotarizationもないため、Gatekeeperの警告は想定内です。macOS 13 以降では右クリックの回避策は使えません。一度起動してから **システム設定 → プライバシーとセキュリティ → このまま開く** を選びます。または隔離属性を自分で外します:

```bash
xattr -dr com.apple.quarantine "/Applications/SayKnow Kit.app"
```

許可したのにアクセシビリティを要求され続ける場合、保存済みのエントリが更新後のアドホック署名と一致していません。次でリセットしてアプリを再起動してください:

```bash
tccutil reset Accessibility com.sayknow.app
```

必ず先に `/Applications` へ移動してください。DMG やダウンロードフォルダから直接起動すると、macOS はランダムな読み取り専用の場所でアプリを実行し、内蔵ディスプレイの明るさに必要なアクセシビリティ権限が保存されません。

**Windows（x64）:** `SayKnow-Kit_0.5.0_x64-setup.exe`（NSIS）または `SayKnow-Kit_0.5.0_x64_en-US.msi` を実行します。インストーラーは**未署名**で、SmartScreenの警告は想定内です。公式Releaseと`SHA256SUMS.txt`を確認した後に「詳細情報 → 実行」を選択してください。

### アンインストール

- **macOS:** 終了してから `/Applications` の SayKnow Kit.app を削除
- **Windows:** 設定 → アプリ → インストールされているアプリ → SayKnow Kit → アンインストール
### ソースからビルド

```bash
git clone https://github.com/jaybeyond/sayknow-kit.git
cd sayknow-kit
pnpm install
pnpm tauri build
```

## 使い方

1. macOSではメニューバー（時計の隣）、Windowsではシステムトレイにアイコンが表示されます（Dock/タスクバーには表示されません）。
2. アイコンをクリック → OpenRouter API キーを入力 → **接続して開始**
3. キーはシステムの認証情報ストレージ（macOS Keychain / Windows Credential Manager）に自動保存
4. アイコンクリックまたは `⌃⌥⌘S`（macOS）/ `Ctrl+Alt+Shift+S`（Windows）で起動 → テキスト入力 → 1.5 秒後に翻訳（アイコンを右クリック → 終了）

### ショートカット

| キー | 動作 |
|---|---|
| `⌃⌥⌘S` (macOS) | ポップオーバーの開閉（グローバル） |
| `Ctrl+Alt+Shift+S` (Windows) | ポップオーバーの開閉（グローバル） |
| `⌃⌥⌘1`–`⌃⌥⌘4` (macOS) / `Ctrl+Alt+Shift+1`–`4` (Windows) | 翻訳 / チャット / クリップボード / ツールで直接開く（グローバル） |
| `⌃⌥⌘M` (macOS) / `Ctrl+Alt+Shift+M` (Windows) | どこからでも新規メモ（グローバル） |
| `⌘1`–`⌘4` (macOS) / `Ctrl+1`–`4` (Windows) | タブ切り替え |
| `⌘/` (macOS) / `Ctrl+/` (Windows) | 全ショートカット — 設定 → ショートカット |
| `⌘⏎` (macOS) | 即座に翻訳（手動モード） |
| `Ctrl+Enter` (Windows) | 即座に翻訳（手動モード） |

### 設定(独立ウィンドウ)

⚙️ → **設定** ボタンで別ウィンドウが開く:
- **一般** — モード、クリップボード、ピン、テーマ、アプリ言語
- **ショートカット** — 全ショートカットを使う場所ごとに一覧、他アプリが使用中のグローバルキーは表示
- **接続** — メイン/フォールバックモデル、ログアウト
- **用語集** — 用語ペア("バックエンドチーム" → "Backend Team")
- **システムプロンプト** — 翻訳/再翻訳プロンプト編集
- **使用量** — 日次/月次 トークン・コスト
- **情報**

## セキュリティ

OpenRouter API キーは課金が発生する認証情報のため、平文では保存しません。OSの認証情報ストレージを使用します。

- macOS **Keychain** (`com.sayknow.app`)
- Windows **Credential Manager**

インストーラーは公式GitHub Releaseからのみ取得し、`SHA256SUMS.txt`を検証してください。v0.5.0のmacOSアプリはDeveloper ID・notarizationなしのアドホック署名で、WindowsインストーラーはAuthenticodeなしの未署名です。GatekeeperとSmartScreenの警告は想定内です。

## ライセンス

[MIT](LICENSE) — 詳細は [English README](README.md) を参照
