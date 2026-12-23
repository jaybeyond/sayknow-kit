//! Local `skc` (Sayknow-CLI) ACP bridge, one-shot runner, and one-click installer.
//!
//! Spawns the user's installed `skc --mode acp` process over stdio NDJSON
//! JSON-RPC 2.0, relays `session/update` notifications and
//! `session/request_permission` prompts to the webview via Tauri events, and
//! keeps the connection alive across turns so sessions, models, thinking
//! levels, tools, and user permissions share the local `~/.skc` setup.

use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, Mutex as AsyncMutex};

/// skc may be installed where macOS asks before letting an app read (an external
/// disk, say), and that prompt holds the handshake until it is answered. A crashed
/// skc fails the request at once; this only bounds the user's answer.
const INIT_TIMEOUT: Duration = Duration::from_secs(if cfg!(target_os = "macos") { 10 * 60 } else { 15 });
const RPC_TIMEOUT: Duration = Duration::from_secs(45);
const VERSION_TIMEOUT: Duration = Duration::from_secs(4);
/// `skc --list-models` resolves every provider's catalog (some over the
/// network), so it routinely takes several seconds.
const MODELS_TIMEOUT: Duration = Duration::from_secs(30);
const ONESHOT_TIMEOUT: Duration = Duration::from_secs(90);
const INSTALL_STEP_TIMEOUT: Duration = Duration::from_secs(180);
/// Browser OAuth callbacks time out after five minutes inside the helper; API
/// key prompts wait on the user, so give the whole flow a generous ceiling.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const LOCAL_PROBE_TIMEOUT: Duration = Duration::from_millis(400);
const MAX_INSTALL_LOG_LINES: usize = 20;
const MAX_LOGIN_ERROR_TAIL: usize = 4096;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkcStatus {
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub default_cwd: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkcInstallProgress {
    pub stage: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct SkcModelItem {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u64>,
}

/// A provider the login helper can authenticate (OAuth or API key).
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct SkcLoginProvider {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize)]
struct SkcLoginOutput {
    text: String,
}

/// The one provider login that may run at a time.
struct LoginHandle {
    pid: Option<u32>,
    stdin_tx: mpsc::UnboundedSender<String>,
}

struct PendingPermission {
    rpc_id: Value,
    session_id: String,
}

struct AcpConnection {
    stdin_tx: StdMutex<Option<mpsc::UnboundedSender<String>>>,
    shutdown_tx: StdMutex<Option<oneshot::Sender<()>>>,
    next_id: AtomicU64,
    pending: StdMutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    permissions: StdMutex<HashMap<String, PendingPermission>>,
    #[cfg(target_os = "macos")]
    terminals: crate::acp_terminal::Terminals,
    alive: AtomicBool,
}

fn build_notification_frame(method: &str, params: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
    })
}

impl AcpConnection {
    fn send_line(&self, value: &Value) -> Result<(), String> {
        if !self.alive.load(Ordering::Acquire) {
            return Err("skc ACP connection is closed".into());
        }
        let line = serde_json::to_string(value).map_err(|e| e.to_string())?;
        let tx = self
            .stdin_tx
            .lock()
            .map_err(|_| "skc stdin lock poisoned".to_string())?
            .clone()
            .ok_or_else(|| "skc ACP stdin closed".to_string())?;
        tx.send(line)
            .map_err(|_| "skc ACP stdin closed".to_string())
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.send_line(&build_notification_frame(method, params))
    }

    async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| "skc pending map poisoned".to_string())?;
            map.insert(id, tx);
        }

        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });

        if let Err(err) = self.send_line(&payload) {
            if let Ok(mut map) = self.pending.lock() {
                map.remove(&id);
            }
            return Err(err);
        }

        let recv = match timeout {
            Some(dur) => match tokio::time::timeout(dur, rx).await {
                Ok(res) => res,
                Err(_) => {
                    if let Ok(mut map) = self.pending.lock() {
                        map.remove(&id);
                    }
                    return Err(format!("skc ACP {method} timed out"));
                }
            },
            None => rx.await,
        };

        recv.map_err(|_| format!("skc ACP connection dropped during {method}"))?
    }

    fn respond_permission(&self, request_id: &str, outcome: Value) -> Result<(), String> {
        let entry = self
            .permissions
            .lock()
            .map_err(|_| "skc permissions lock poisoned".to_string())?
            .remove(request_id)
            .ok_or_else(|| format!("unknown or expired permission request: {request_id}"))?;
        let response = json!({
            "jsonrpc": "2.0",
            "id": entry.rpc_id,
            "result": { "outcome": outcome },
        });
        self.send_line(&response)
    }

    fn cancel_session_permissions(&self, session_id: &str) {
        let matched: Vec<Value> = match self.permissions.lock() {
            Ok(mut map) => {
                let ids: Vec<String> = map
                    .iter()
                    .filter(|(_, p)| p.session_id == session_id)
                    .map(|(k, _)| k.clone())
                    .collect();
                ids.into_iter()
                    .filter_map(|k| map.remove(&k).map(|p| p.rpc_id))
                    .collect()
            }
            Err(_) => Vec::new(),
        };
        for rpc_id in matched {
            let response = json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": { "outcome": { "outcome": "cancelled" } },
            });
            let _ = self.send_line(&response);
        }
    }

    fn fail_all(&self, reason: &str) {
        self.alive.store(false, Ordering::Release);
        // Dropping stdin_tx closes the child's stdin so `skc --mode acp` exits
        // cleanly; signaling shutdown_tx wakes the reader task to reap/kill it.
        if let Ok(mut tx) = self.stdin_tx.lock() {
            tx.take();
        }
        if let Ok(mut stop) = self.shutdown_tx.lock() {
            if let Some(tx) = stop.take() {
                let _ = tx.send(());
            }
        }
        if let Ok(mut map) = self.pending.lock() {
            for (_, tx) in map.drain() {
                let _ = tx.send(Err(reason.to_string()));
            }
        }
        if let Ok(mut perms) = self.permissions.lock() {
            perms.clear();
        }
        #[cfg(target_os = "macos")]
        self.terminals.kill_all();
    }
}

#[derive(Default)]
struct Current {
    conn: Option<Arc<AcpConnection>>,
    /// Counts `disconnect` calls, so a start that was under way notices one.
    ended: u64,
    quitting: bool,
}

#[derive(Default)]
pub struct SkcState {
    conn: AsyncMutex<Option<Arc<AcpConnection>>>,
    /// The same connection from before its handshake on. `conn` is locked for as
    /// long as that takes (minutes, when macOS is asking for a permission), so
    /// whoever must not wait ends it through here.
    current: StdMutex<Current>,
    oneshots: StdMutex<HashMap<String, u32>>,
    installing: AtomicBool,
    login: StdMutex<Option<LoginHandle>>,
}

impl SkcState {
    /// Ends the connection, or the start of one, without waiting for it.
    /// Returns whether it was still alive.
    fn disconnect(&self, reason: &str, quitting: bool) -> bool {
        let conn = {
            let mut current = self.current.lock().unwrap_or_else(|e| e.into_inner());
            current.ended += 1;
            current.quitting |= quitting;
            current.conn.take()
        };
        let Some(conn) = conn else { return false };
        let was_alive = conn.alive.load(Ordering::Acquire);
        conn.fail_all(reason);
        was_alive
    }

    /// The token `register` needs. Taken before anything of skc is read or run.
    fn begin_start(&self) -> Result<u64, String> {
        let current = self.current.lock().map_err(|e| e.to_string())?;
        if current.quitting {
            return Err("app shutting down".into());
        }
        Ok(current.ended)
    }

    fn register(&self, start: u64, conn: &Arc<AcpConnection>) -> Result<(), String> {
        let mut current = self.current.lock().map_err(|e| e.to_string())?;
        if current.ended != start {
            drop(current);
            conn.fail_all("skc was restarted while starting");
            return Err("skc was restarted while starting".into());
        }
        current.conn = Some(Arc::clone(conn));
        Ok(())
    }
}

#[derive(Debug, PartialEq)]
enum WireMessage {
    Response {
        id: u64,
        result: Option<Value>,
        error: Option<Value>,
    },
    Notification {
        method: String,
        params: Value,
    },
    ServerRequest {
        id: Value,
        method: String,
        params: Value,
    },
    Ignored,
}

fn classify_wire_message(value: Value) -> WireMessage {
    let Some(obj) = value.as_object() else {
        return WireMessage::Ignored;
    };
    let method = obj.get("method").and_then(Value::as_str).map(String::from);
    let id = obj.get("id").cloned();

    match (method, id) {
        (Some(method), Some(id)) => WireMessage::ServerRequest {
            id,
            method,
            params: obj.get("params").cloned().unwrap_or(Value::Null),
        },
        (Some(method), None) => WireMessage::Notification {
            method,
            params: obj.get("params").cloned().unwrap_or(Value::Null),
        },
        (None, Some(id)) => {
            let Some(num) = id.as_u64() else {
                return WireMessage::Ignored;
            };
            WireMessage::Response {
                id: num,
                result: obj.get("result").cloned(),
                error: obj.get("error").cloned(),
            }
        }
        (None, None) => WireMessage::Ignored,
    }
}

fn format_rpc_error(error: &Value) -> String {
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("skc ACP request failed");
    let details = error
        .get("data")
        .and_then(|d| d.get("details"))
        .and_then(Value::as_str);
    match details {
        Some(detail) if !detail.is_empty() && detail != message => format!("{message}: {detail}"),
        _ => message.to_string(),
    }
}

pub fn user_home() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

pub fn default_cwd() -> String {
    if let Some(home) = user_home() {
        if home.is_dir() {
            return home.to_string_lossy().into_owned();
        }
    }
    std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| {
            #[cfg(windows)]
            {
                "C:\\".to_string()
            }
            #[cfg(not(windows))]
            {
                "/".to_string()
            }
        })
}

fn standard_bin_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(bun_install) = std::env::var_os("BUN_INSTALL").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(bun_install).join("bin"));
    }
    #[cfg(windows)]
    {
        if let Some(h) = home {
            dirs.push(h.join(".bun").join("bin"));
            dirs.push(h.join(".local").join("bin"));
            dirs.push(h.join(".cargo").join("bin"));
        }
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(appdata).join("npm"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(local).join("Programs"));
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(h) = home {
            dirs.push(h.join(".bun").join("bin"));
            dirs.push(h.join(".local").join("bin"));
            dirs.push(h.join(".volta").join("bin"));
            dirs.push(h.join(".npm-global").join("bin"));
            dirs.push(h.join(".asdf").join("shims"));
            dirs.push(h.join(".mise").join("shims"));
            dirs.push(h.join(".cargo").join("bin"));
        }
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/usr/bin"));
        dirs.push(PathBuf::from("/bin"));
    }
    dirs
}

fn skc_candidate_names() -> &'static [&'static str] {
    #[cfg(windows)]
    {
        &["skc.exe", "skc.cmd", "skc.bat", "skc"]
    }
    #[cfg(not(windows))]
    {
        &["skc"]
    }
}

fn bun_candidate_names() -> &'static [&'static str] {
    #[cfg(windows)]
    {
        &["bun.exe", "bun.cmd", "bun.bat", "bun"]
    }
    #[cfg(not(windows))]
    {
        &["bun"]
    }
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn find_bin_in_dirs(dirs: &[PathBuf], names: &[&str]) -> Option<PathBuf> {
    for dir in dirs {
        for name in names {
            let candidate = dir.join(name);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn search_dirs_with_path() -> Vec<PathBuf> {
    let home = user_home();
    let mut dirs = standard_bin_dirs(home.as_deref());
    if let Some(path_var) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path_var));
    }
    dirs
}

fn resolve_skc_bin() -> Option<PathBuf> {
    find_bin_in_dirs(&search_dirs_with_path(), skc_candidate_names())
}

fn resolve_bun_bin() -> Option<PathBuf> {
    find_bin_in_dirs(&search_dirs_with_path(), bun_candidate_names())
}

/// Build a child `PATH` that guarantees `skc`'s own bin directory (e.g.
/// `~/.bun/bin` for its `#!/usr/bin/env bun` shebang) and standard toolchains
/// remain reachable even when the GUI app is launched from Finder with a
/// minimal system `PATH`.
fn build_child_path(
    primary_dir: Option<&Path>,
    existing_path: Option<&std::ffi::OsStr>,
    home: Option<&Path>,
) -> OsString {
    let mut ordered = Vec::new();
    let mut seen = HashSet::new();

    let mut push = |dir: PathBuf| {
        if !dir.as_os_str().is_empty() && seen.insert(dir.clone()) {
            ordered.push(dir);
        }
    };

    if let Some(dir) = primary_dir {
        push(dir.to_path_buf());
    }
    for dir in standard_bin_dirs(home) {
        push(dir);
    }
    if let Some(path_var) = existing_path {
        for dir in std::env::split_paths(path_var) {
            push(dir);
        }
    }

    std::env::join_paths(ordered).unwrap_or_else(|_| {
        existing_path
            .map(OsString::from)
            .unwrap_or_default()
    })
}

/// `PATH` for commands the agent runs through this app.
#[cfg(target_os = "macos")]
pub fn child_path() -> OsString {
    build_child_path(None, std::env::var_os("PATH").as_deref(), user_home().as_deref())
}

fn prepare_command(bin_path: &Path) -> Command {
    let home = user_home();
    let existing = std::env::var_os("PATH");
    let child_path = build_child_path(bin_path.parent(), existing.as_deref(), home.as_deref());
    let mut cmd = Command::new(bin_path);
    cmd.env("PATH", child_path)
        .env("NO_COLOR", "1")
        .env("TERM", "dumb");
    // skc reads its open-file limit through a login shell, only to print a warning no one
    // sees here. That shell runs the user's profile, which can touch folders macOS guards.
    #[cfg(target_os = "macos")]
    cmd.env("SKC_SKIP_NOFILE_CHECK", "1");
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Strip ANSI CSI/OSC escape sequences and control characters from installer output.
fn sanitize_output_line(raw: &str) -> String {
    strip_terminal_codes(raw, false).trim().to_string()
}

/// Strip ANSI CSI/OSC escape sequences and control characters, optionally
/// keeping line breaks so multi-line output survives.
fn strip_terminal_codes(raw: &str, keep_newlines: bool) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
            continue;
        }
        if !ch.is_control() || ch == '\t' || (keep_newlines && ch == '\n') {
            out.push(ch);
        }
    }
    out
}

async fn drain_stream<R: AsyncRead + Unpin>(
    reader: R,
    app: AppHandle,
    stage: String,
    tail: Arc<StdMutex<VecDeque<String>>>,
) {
    let mut lines = BufReader::new(reader).lines();
    while let Ok(Some(raw)) = lines.next_line().await {
        // Installers like bun/curl may write carriage-return progress updates
        // within a single line; take the final visible segment.
        let segment = raw.rsplit('\r').next().unwrap_or(&raw);
        let cleaned = sanitize_output_line(segment);
        if cleaned.is_empty() {
            continue;
        }
        if let Ok(mut buf) = tail.lock() {
            if buf.len() >= MAX_INSTALL_LOG_LINES {
                buf.pop_front();
            }
            buf.push_back(cleaned.clone());
        }
        let _ = app.emit(
            "skc:install-progress",
            SkcInstallProgress {
                stage: stage.clone(),
                line: Some(cleaned),
            },
        );
    }
}

async fn run_install_step(
    app: &AppHandle,
    stage: &str,
    mut cmd: Command,
    label: &str,
) -> Result<(), String> {
    let _ = app.emit(
        "skc:install-progress",
        SkcInstallProgress {
            stage: stage.to_string(),
            line: None,
        },
    );

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to launch {label}: {e}"))?;

    let tail = Arc::new(StdMutex::new(VecDeque::<String>::new()));
    let stdout_task = child.stdout.take().map(|out| {
        tokio::spawn(drain_stream(
            out,
            app.clone(),
            stage.to_string(),
            Arc::clone(&tail),
        ))
    });
    let stderr_task = child.stderr.take().map(|err| {
        tokio::spawn(drain_stream(
            err,
            app.clone(),
            stage.to_string(),
            Arc::clone(&tail),
        ))
    });

    let status = match tokio::time::timeout(INSTALL_STEP_TIMEOUT, child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(e)) => return Err(format!("{label} failed: {e}")),
        Err(_) => {
            let _ = child.start_kill();
            return Err(format!("{label} timed out"));
        }
    };

    if let Some(task) = stdout_task {
        let _ = task.await;
    }
    if let Some(task) = stderr_task {
        let _ = task.await;
    }

    if !status.success() {
        let detail = tail
            .lock()
            .ok()
            .and_then(|buf| buf.iter().rev().take(4).cloned().collect::<Vec<_>>().into_iter().rev().reduce(|a, b| format!("{a}\n{b}")))
            .unwrap_or_default();
        return Err(if detail.is_empty() {
            format!("{label} exited with status {status}")
        } else {
            format!("{label} failed:\n{detail}")
        });
    }

    Ok(())
}

async fn probe_version(bin_path: &Path) -> Option<String> {
    let mut cmd = prepare_command(bin_path);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(VERSION_TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    parse_skc_version(&text)
}

fn parse_skc_version(output: &str) -> Option<String> {
    let line = output.lines().find(|l| !l.trim().is_empty())?.trim();
    if let Some(rest) = line.strip_prefix("skc/") {
        return Some(rest.trim().to_string());
    }
    if let Some(rest) = line.strip_prefix("skc v") {
        return Some(rest.trim().to_string());
    }
    Some(line.to_string())
}

fn parse_context_length(token: &str) -> Option<u64> {
    let s = token.trim();
    if let Some(n) = s.strip_suffix('M').or_else(|| s.strip_suffix('m')) {
        let v: f64 = n.parse().ok()?;
        return Some((v * 1_000_000.0).round() as u64);
    }
    if let Some(n) = s.strip_suffix('K').or_else(|| s.strip_suffix('k')) {
        let v: f64 = n.parse().ok()?;
        return Some((v * 1_000.0).round() as u64);
    }
    s.parse::<u64>().ok()
}

fn is_non_chat_model(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    lower.contains("embedding")
        || lower.starts_with("embed-")
        || lower.contains("/embed-")
        || lower.ends_with("-embed")
}

/// Parses the "Provider models" table of `skc --list-models`: one row per
/// model that `skc` reports as available. Placeholders (`context <= 1`) and
/// embedding-only models are dropped here; keyless local servers are verified
/// for login and live reachability before returning to the UI.
fn parse_list_models_output(output: &str) -> Vec<SkcModelItem> {
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    let mut in_provider_table = false;
    for raw in output.lines() {
        let line = raw.trim();
        match line {
            "Provider models" => {
                in_provider_table = true;
                continue;
            }
            "Canonical models" => {
                in_provider_table = false;
                continue;
            }
            _ => {}
        }
        if !in_provider_table {
            continue;
        }
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 2 || (cols[0] == "provider" && cols[1] == "model") {
            continue;
        }
        if is_non_chat_model(cols[1]) {
            continue;
        }
        let context_length = cols.get(2).and_then(|c| parse_context_length(c));
        // Discovery leaves placeholder rows such as `anthropic other 1 1`; a
        // one-token context cannot hold a prompt, so it is not a usable model.
        if context_length.is_some_and(|n| n <= 1) {
            continue;
        }
        let id = format!("{}/{}", cols[0], cols[1]);
        if !seen.insert(id.clone()) {
            continue;
        }
        items.push(SkcModelItem {
            id,
            name: cols[1].to_string(),
            context_length,
        });
    }
    items
}

/// Parses `cli.ts status`: a "Logged-in providers:" header, then `id  (status)` rows.
fn parse_logged_in_providers(output: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in output.lines() {
        let trimmed = raw.trim();
        let Some((id, status)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        if is_valid_provider_id(id)
            && status.trim_start().starts_with('(')
            && seen.insert(id.to_string())
        {
            out.push(id.to_string());
        }
    }
    out
}

/// `antigravity-acp` persists its session outside `agent.db` in
/// `~/.skc/agent/antigravity-personal/skc-provider-state.json`.
fn antigravity_acp_authenticated(home: Option<&Path>) -> bool {
    let Some(home) = home else {
        return false;
    };
    let path = home
        .join(".skc")
        .join("agent")
        .join("antigravity-personal")
        .join("skc-provider-state.json");
    let Ok(raw) = std::fs::read_to_string(path) else {
        return false;
    };
    let Ok(json) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let has_auth_time = json
        .get("authenticatedAt")
        .and_then(Value::as_u64)
        .is_some_and(|ts| ts > 0);
    let has_models = json
        .get("models")
        .and_then(Value::as_array)
        .is_some_and(|models| !models.is_empty());
    has_auth_time && has_models
}

/// Local/self-hosted providers that `skc` registers as keyless or caches even
/// when the daemon is stopped. Each entry maps to `(env_var, default_base_url)`.
fn local_provider_default_endpoint(provider: &str) -> Option<(&'static str, &'static str)> {
    match provider {
        "ollama" => Some(("OLLAMA_BASE_URL", "http://127.0.0.1:11434")),
        "lm-studio" => Some(("LM_STUDIO_BASE_URL", "http://127.0.0.1:1234/v1")),
        "llama.cpp" => Some(("LLAMA_CPP_BASE_URL", "http://127.0.0.1:8080")),
        "vllm" => Some(("VLLM_BASE_URL", "http://127.0.0.1:8000/v1")),
        "sglang" => Some(("SGLANG_BASE_URL", "http://127.0.0.1:30000/v1")),
        "omlx" => Some(("OMLX_BASE_URL", "http://127.0.0.1:8000/v1")),
        _ => None,
    }
}

fn parse_host_port(url: &str) -> Option<(String, u16)> {
    let trimmed = url.trim();
    let (default_port, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        (443u16, r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        (80u16, r)
    } else {
        return None;
    };
    let authority = rest.split(&['/', '?', '#'][..]).next()?.trim();
    if authority.is_empty() {
        return None;
    }
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    if let Some(rest) = host_port.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        if host.is_empty() {
            return None;
        }
        let port = match after.strip_prefix(':') {
            Some(p) => p.parse::<u16>().ok()?,
            None if after.is_empty() => default_port,
            None => return None,
        };
        return Some((host.to_string(), port));
    }
    if let Some((host, port_str)) = host_port.rsplit_once(':') {
        if host.is_empty() {
            return None;
        }
        let port = port_str.parse::<u16>().ok()?;
        Some((host.to_string(), port))
    } else {
        Some((host_port.to_string(), default_port))
    }
}

async fn probe_local_provider(provider: &str) -> bool {
    let Some((env_var, default_url)) = local_provider_default_endpoint(provider) else {
        return true;
    };
    let url = std::env::var(env_var)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default_url.to_string());
    let Some((host, port)) = parse_host_port(&url) else {
        return false;
    };
    matches!(
        tokio::time::timeout(
            LOCAL_PROBE_TIMEOUT,
            tokio::net::TcpStream::connect((host.as_str(), port)),
        )
        .await,
        Ok(Ok(_))
    )
}

/// Drops local/keyless providers that are neither signed in nor reachable right
/// now, so stale `models.db` rows (e.g. a stopped LM Studio or Ollama) cannot
/// be offered as selectable models.
fn filter_usable_models(
    items: Vec<SkcModelItem>,
    logged_in: Option<&HashSet<String>>,
    reachable_local: &HashSet<String>,
) -> Vec<SkcModelItem> {
    items
        .into_iter()
        .filter(|item| {
            let provider = item.id.split('/').next().unwrap_or("");
            if local_provider_default_endpoint(provider).is_some() {
                if !reachable_local.contains(provider) {
                    return false;
                }
                if let Some(auth) = logged_in {
                    if !auth.contains(provider) {
                        return false;
                    }
                }
            }
            true
        })
        .collect()
}

async fn list_logged_in_providers() -> Result<HashSet<String>, String> {
    let mut providers = HashSet::new();
    let mut cmd = login_cli_command()?;
    cmd.arg("status")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(VERSION_TIMEOUT * 4, cmd.output())
        .await
        .map_err(|_| "checking signed-in providers timed out".to_string())?
        .map_err(|e| format!("failed to check signed-in providers: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(login_error_detail(&err)
            .unwrap_or_else(|| "failed to check signed-in providers".to_string()));
    }
    for id in parse_logged_in_providers(&String::from_utf8_lossy(&output.stdout)) {
        providers.insert(id);
    }
    if antigravity_acp_authenticated(user_home().as_deref()) {
        providers.insert("antigravity-acp".to_string());
    }
    Ok(providers)
}

fn restart_bridge_after_auth_change(
    app: &AppHandle,
    state: &SkcState,
    provider: &str,
) -> bool {
    let restarted = state.disconnect("provider credentials changed", false);
    let _ = app.emit(
        "skc:auth-changed",
        json!({ "provider": provider, "restarted": restarted }),
    );
    restarted
}

/// Provider ids are passed to the login helper as an argument; keep them to the
/// shape every skc provider id has so nothing can pose as a flag.
fn is_valid_provider_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    matches!(bytes.next(), Some(b) if b.is_ascii_lowercase() || b.is_ascii_digit())
        && id.len() <= 64
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.'))
}

/// Parses `cli.ts list`: an "Available providers:" header, then `id  Name` rows.
fn parse_login_providers(output: &str) -> Vec<SkcLoginProvider> {
    output
        .lines()
        .filter_map(|raw| {
            let (id, name) = raw.trim().split_once(char::is_whitespace)?;
            is_valid_provider_id(id).then(|| SkcLoginProvider {
                id: id.to_string(),
                name: name.trim().to_string(),
            })
        })
        .collect()
}

fn coding_agent_candidates(skc_real: Option<&Path>, home: Option<&Path>) -> Vec<PathBuf> {
    let mut packages = Vec::new();
    if let Some(pkg) = skc_real.and_then(|real| {
        real.ancestors().find(|dir| {
            dir.file_name() == Some("coding-agent".as_ref())
                && dir.parent().and_then(Path::file_name) == Some("@sayknow-cli".as_ref())
        })
    }) {
        packages.push(pkg.to_path_buf());
    }
    if let Some(home) = home {
        let global = home
            .join(".bun")
            .join("install")
            .join("global")
            .join("node_modules")
            .join("@sayknow-cli")
            .join("coding-agent");
        if !packages.contains(&global) {
            packages.push(global);
        }
    }
    packages
}

/// Where `@sayknow-cli/ai`'s CLI lives: the non-TUI entry point that runs a
/// provider's OAuth or API-key flow and stores the credential in the agent
/// database `skc` reads. The copy nested under `coding-agent` (the exact version
/// skc depends on) comes before the hoisted one.
fn login_cli_candidates(skc_real: Option<&Path>, home: Option<&Path>) -> Vec<PathBuf> {
    let packages = coding_agent_candidates(skc_real, home);
    let ai_cli = |scope: &Path| scope.join("ai").join("src").join("cli.ts");
    let mut out: Vec<PathBuf> = Vec::new();
    for pkg in packages {
        for candidate in [
            Some(ai_cli(&pkg.join("node_modules").join("@sayknow-cli"))),
            pkg.parent().map(ai_cli),
        ]
        .into_iter()
        .flatten()
        {
            if !out.contains(&candidate) {
                out.push(candidate);
            }
        }
    }
    out
}

fn login_cli_command() -> Result<Command, String> {
    let skc_real = resolve_skc_bin().and_then(|bin| std::fs::canonicalize(bin).ok());
    let script = login_cli_candidates(skc_real.as_deref(), user_home().as_deref())
        .into_iter()
        .find(|path| path.is_file());
    match (resolve_bun_bin(), script) {
        (Some(bun), Some(script)) => {
            let mut cmd = prepare_command(&bun);
            cmd.arg(script);
            Ok(cmd)
        }
        _ => Err(
            "This Sayknow-CLI install has no provider login helper. Run `skc` in a terminal and use /login."
                .to_string(),
        ),
    }
}

/// Last non-empty stderr line, minus the helper's `Error: ` prefix.
fn login_error_detail(tail: &str) -> Option<String> {
    let line = tail.lines().rev().map(str::trim).find(|l| !l.is_empty())?;
    Some(line.strip_prefix("Error: ").unwrap_or(line).to_string())
}

/// Streams a login helper pipe to the webview as sanitized text chunks. Prompts
/// are written without a trailing newline, so this cannot be line-buffered.
async fn stream_login_output<R: AsyncRead + Unpin>(
    mut reader: R,
    app: AppHandle,
    tail: Option<Arc<StdMutex<String>>>,
) {
    let mut buf = [0u8; 4096];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let n = match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        pending.extend_from_slice(&buf[..n]);
        // Hold back a multi-byte character split across reads.
        let complete = match std::str::from_utf8(&pending) {
            Ok(text) => text.len(),
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            Err(_) => pending.len(),
        };
        let chunk: Vec<u8> = pending.drain(..complete).collect();
        let text = strip_terminal_codes(&String::from_utf8_lossy(&chunk), true);
        if text.is_empty() {
            continue;
        }
        if let Some(tail) = &tail {
            if let Ok(mut t) = tail.lock() {
                t.push_str(&text);
                if t.len() > MAX_LOGIN_ERROR_TAIL {
                    let mut cut = t.len() - MAX_LOGIN_ERROR_TAIL;
                    while !t.is_char_boundary(cut) {
                        cut += 1;
                    }
                    t.drain(..cut);
                }
            }
        }
        let _ = app.emit("skc:login-output", SkcLoginOutput { text });
    }
}

async fn spawn_acp_connection(app: AppHandle, state: &SkcState) -> Result<Arc<AcpConnection>, String> {
    let start = state.begin_start()?;
    let bin_path = resolve_skc_bin().ok_or_else(|| {
        "Sayknow-CLI (skc) is not installed on this machine.".to_string()
    })?;

    let mut cmd = prepare_command(&bin_path);
    // macOS attributes permissions to whichever app started the process tree. skc shares one
    // background broker between all its clients, so without a broker of our own the tools run
    // under the name of the terminal that happened to start it. Older skc versions ignore these.
    #[cfg(target_os = "macos")]
    {
        let pid = std::process::id();
        cmd.env("SKC_BROKER_SCOPE", format!("sayknow-kit-{pid}"))
            .env("SKC_BROKER_OWNER_PID", pid.to_string());
    }
    cmd.args(["--mode", "acp"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to launch skc ({}): {e}", bin_path.display()))?;

    let child_stdin = child
        .stdin
        .take()
        .ok_or_else(|| "skc ACP stdin unavailable".to_string())?;
    let child_stdout = child
        .stdout
        .take()
        .ok_or_else(|| "skc ACP stdout unavailable".to_string())?;
    let child_stderr = child.stderr.take();

    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

    let conn = Arc::new(AcpConnection {
        stdin_tx: StdMutex::new(Some(stdin_tx)),
        shutdown_tx: StdMutex::new(Some(shutdown_tx)),
        next_id: AtomicU64::new(1),
        pending: StdMutex::new(HashMap::new()),
        permissions: StdMutex::new(HashMap::new()),
        #[cfg(target_os = "macos")]
        terminals: Default::default(),
        alive: AtomicBool::new(true),
    });

    // Dedicated stdin writer so concurrent requests and permission responses
    // serialize cleanly line by line without ever interleaving JSON frames.
    tokio::spawn(async move {
        let mut stdin = child_stdin;
        while let Some(line) = stdin_rx.recv().await {
            if stdin.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if stdin.write_all(b"\n").await.is_err() {
                break;
            }
            if stdin.flush().await.is_err() {
                break;
            }
        }
        let _ = stdin.shutdown().await;
    });

    if let Some(stderr) = child_stderr {
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if !line.trim().is_empty() {
                    log::debug!("[skc stderr] {line}");
                }
            }
        });
    }

    // Stdout reader and process lifecycle owner.
    let reader_conn = Arc::clone(&conn);
    let reader_app = app.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(child_stdout).lines();
        loop {
            let line = tokio::select! {
                _ = &mut shutdown_rx => break,
                next = lines.next_line() => match next {
                    Ok(Some(line)) => line,
                    _ => break,
                },
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                log::warn!("[skc acp] non-JSON stdout line ignored");
                continue;
            };
            match classify_wire_message(value) {
                WireMessage::Response { id, result, error } => {
                    let tx = reader_conn
                        .pending
                        .lock()
                        .ok()
                        .and_then(|mut map| map.remove(&id));
                    if let Some(tx) = tx {
                        let outcome = match error {
                            Some(err) => Err(format_rpc_error(&err)),
                            None => Ok(result.unwrap_or(Value::Null)),
                        };
                        let _ = tx.send(outcome);
                    }
                }
                WireMessage::Notification { method, params } => {
                    if method == "session/update" {
                        let _ = reader_app.emit("skc:session-update", params);
                    }
                }
                WireMessage::ServerRequest { id, method, params } => {
                    #[cfg(target_os = "macos")]
                    if crate::acp_terminal::METHODS.contains(&method.as_str()) {
                        // Off the reader: wait_for_exit lasts as long as the command.
                        let conn = Arc::clone(&reader_conn);
                        tokio::spawn(async move {
                            let mut response = json!({ "jsonrpc": "2.0", "id": id });
                            match conn.terminals.handle(&method, params).await {
                                Ok(result) => response["result"] = result,
                                Err(message) => response["error"] = json!({ "code": -32603, "message": message }),
                            }
                            let _ = conn.send_line(&response);
                        });
                        continue;
                    }
                    if method == "session/request_permission" {
                        let request_id = uuid::Uuid::new_v4().to_string();
                        let session_id = params
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        if let Ok(mut perms) = reader_conn.permissions.lock() {
                            perms.insert(
                                request_id.clone(),
                                PendingPermission {
                                    rpc_id: id,
                                    session_id: session_id.clone(),
                                },
                            );
                        }
                        let payload = json!({
                            "requestId": request_id,
                            "sessionId": session_id,
                            "toolCall": params.get("toolCall").cloned().unwrap_or(Value::Null),
                            "options": params.get("options").cloned().unwrap_or_else(|| json!([])),
                        });
                        let _ = reader_app.emit("skc:permission-request", payload);
                    } else {
                        let err = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": {
                                "code": -32601,
                                "message": format!("Method not found: {method}"),
                            }
                        });
                        let _ = reader_conn.send_line(&err);
                    }
                }
                WireMessage::Ignored => {}
            }
        }

        reader_conn.fail_all("skc ACP process exited");
        let _ = tokio::time::timeout(Duration::from_millis(400), child.wait()).await;
        let _ = child.start_kill();
        let _ = reader_app.emit("skc:disconnected", ());
    });

    // Perform ACP initialize handshake with explicit prompt permission handling.
    let init_params = json!({
        "protocolVersion": 1,
        "clientCapabilities": {
            // Commands run here so macOS asks for permissions in this app's name.
            "terminal": cfg!(target_os = "macos"),
            "_meta": {
                "skc": {
                    "permissionHandling": "prompt"
                }
            }
        },
        "clientInfo": {
            "name": "sayknow-kit",
            "version": env!("CARGO_PKG_VERSION"),
        }
    });
    state.register(start, &conn)?;
    if let Err(err) = conn.request("initialize", init_params, Some(INIT_TIMEOUT)).await {
        conn.fail_all(&err);
        return Err(err);
    }

    Ok(conn)
}

async fn ensure_connected(app: &AppHandle, state: &SkcState) -> Result<Arc<AcpConnection>, String> {
    let mut guard = state.conn.lock().await;
    if let Some(existing) = guard.as_ref() {
        if existing.alive.load(Ordering::Acquire) {
            return Ok(Arc::clone(existing));
        }
    }
    let fresh = spawn_acp_connection(app.clone(), state).await?;
    *guard = Some(Arc::clone(&fresh));
    Ok(fresh)
}

async fn probe_status() -> SkcStatus {
    let cwd = default_cwd();
    let Some(bin) = resolve_skc_bin() else {
        return SkcStatus {
            installed: false,
            path: None,
            version: None,
            default_cwd: cwd,
        };
    };
    let version = probe_version(&bin).await;
    SkcStatus {
        installed: true,
        path: Some(bin.to_string_lossy().into_owned()),
        version,
        default_cwd: cwd,
    }
}

#[tauri::command]
pub async fn skc_status() -> SkcStatus {
    probe_status().await
}

/// One-click installer / updater for Sayknow-CLI (`skc`).
///
/// Installs Bun automatically when missing, then runs
/// `bun install -g sayknow-cli@latest`, verifies `skc --version`, resets any
/// stale ACP bridge process, and broadcasts `skc:status-changed` to all open
/// windows so the Settings window and main popover stay in sync.
#[tauri::command]
pub async fn skc_install(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
) -> Result<SkcStatus, String> {
    if state
        .installing
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("Sayknow-CLI installation is already in progress.".to_string());
    }

    struct InstallGuard<'a>(&'a AtomicBool);
    impl Drop for InstallGuard<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::Release);
        }
    }
    let _guard = InstallGuard(&state.installing);

    let result = async {
        let _ = app.emit(
            "skc:install-progress",
            SkcInstallProgress {
                stage: "checking".to_string(),
                line: None,
            },
        );

        let bun_bin = match resolve_bun_bin() {
            Some(bin) => bin,
            None => {
                let home = user_home();
                let existing = std::env::var_os("PATH");
                let child_path = build_child_path(None, existing.as_deref(), home.as_deref());

                #[cfg(windows)]
                let bun_cmd = {
                    let mut cmd = Command::new("powershell");
                    cmd.args([
                        "-NoProfile",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-Command",
                        "irm bun.sh/install.ps1 | iex",
                    ]);
                    cmd.env("PATH", child_path).env("NO_COLOR", "1");
                    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                    cmd.creation_flags(CREATE_NO_WINDOW);
                    cmd
                };
                #[cfg(not(windows))]
                let bun_cmd = {
                    let mut cmd = Command::new("/bin/bash");
                    cmd.args(["-c", "curl -fsSL https://bun.sh/install | bash"]);
                    cmd.env("PATH", child_path)
                        .env("NO_COLOR", "1")
                        .env("TERM", "dumb");
                    cmd
                };

                run_install_step(&app, "installing-bun", bun_cmd, "Bun installer").await?;

                resolve_bun_bin().ok_or_else(|| {
                    "Bun installation finished, but the `bun` binary was not found in ~/.bun/bin or PATH."
                        .to_string()
                })?
            }
        };

        let mut skc_cmd = prepare_command(&bun_bin);
        skc_cmd.args(["install", "-g", "--no-cache", "sayknow-cli@latest"]);
        run_install_step(
            &app,
            "installing-skc",
            skc_cmd,
            "bun install -g --no-cache sayknow-cli@latest",
        )
        .await?;

        let _ = app.emit(
            "skc:install-progress",
            SkcInstallProgress {
                stage: "verifying".to_string(),
                line: None,
            },
        );

        let status = probe_status().await;
        if !status.installed {
            return Err(
                "Installation completed, but `skc` could not be located in ~/.bun/bin or PATH."
                    .to_string(),
            );
        }

        // Drop any pre-existing ACP bridge so subsequent turns launch the freshly
        // installed / upgraded `skc` binary.
        state.disconnect("skc reinstalled", false);

        let _ = app.emit("skc:status-changed", &status);
        let _ = app.emit(
            "skc:install-progress",
            SkcInstallProgress {
                stage: "done".to_string(),
                line: status.version.as_ref().map(|v| format!("skc v{v}")),
            },
        );

        Ok(status)
    }
    .await;

    if let Err(ref err) = result {
        let _ = app.emit(
            "skc:install-progress",
            SkcInstallProgress {
                stage: "error".to_string(),
                line: Some(err.clone()),
            },
        );
    }

    result
}

#[tauri::command]
pub async fn skc_session_new(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    cwd: String,
) -> Result<Value, String> {
    let resolved = resolve_valid_cwd(&cwd)?;
    let conn = ensure_connected(&app, &state).await?;
    conn.request(
        "session/new",
        json!({ "cwd": resolved, "mcpServers": [] }),
        Some(RPC_TIMEOUT),
    )
    .await
}

#[tauri::command]
pub async fn skc_session_resume(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    session_id: String,
    cwd: String,
) -> Result<Value, String> {
    let resolved = resolve_valid_cwd(&cwd)?;
    let conn = ensure_connected(&app, &state).await?;
    conn.request(
        "session/resume",
        json!({ "sessionId": session_id, "cwd": resolved, "mcpServers": [] }),
        Some(RPC_TIMEOUT),
    )
    .await
}

#[tauri::command]
pub async fn skc_session_load(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    session_id: String,
    cwd: String,
) -> Result<Value, String> {
    let resolved = resolve_valid_cwd(&cwd)?;
    let conn = ensure_connected(&app, &state).await?;
    conn.request(
        "session/load",
        json!({ "sessionId": session_id, "cwd": resolved, "mcpServers": [] }),
        Some(RPC_TIMEOUT),
    )
    .await
}

#[tauri::command]
pub async fn skc_session_list(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    cwd: Option<String>,
) -> Result<Value, String> {
    let conn = ensure_connected(&app, &state).await?;
    let params = match cwd.filter(|c| !c.trim().is_empty()) {
        Some(dir) => json!({ "cwd": dir }),
        None => json!({}),
    };
    conn.request("session/list", params, Some(RPC_TIMEOUT)).await
}

#[tauri::command]
pub async fn skc_session_close(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    session_id: String,
) -> Result<Value, String> {
    let conn = ensure_connected(&app, &state).await?;
    conn.cancel_session_permissions(&session_id);
    conn.request(
        "session/close",
        json!({ "sessionId": session_id }),
        Some(RPC_TIMEOUT),
    )
    .await
}

#[tauri::command]
pub async fn skc_session_delete(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    session_id: String,
) -> Result<Value, String> {
    let conn = ensure_connected(&app, &state).await?;
    conn.cancel_session_permissions(&session_id);
    conn.request(
        "session/delete",
        json!({ "sessionId": session_id }),
        Some(RPC_TIMEOUT),
    )
    .await
}

#[tauri::command]
pub async fn skc_session_set_config(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    session_id: String,
    config_id: String,
    value: String,
) -> Result<Value, String> {
    let conn = ensure_connected(&app, &state).await?;
    conn.request(
        "session/set_config_option",
        json!({
            "sessionId": session_id,
            "configId": config_id,
            "value": value,
        }),
        Some(RPC_TIMEOUT),
    )
    .await
}

#[tauri::command]
pub async fn skc_session_set_mode(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    session_id: String,
    mode_id: String,
) -> Result<Value, String> {
    let conn = ensure_connected(&app, &state).await?;
    conn.request(
        "session/set_mode",
        json!({ "sessionId": session_id, "modeId": mode_id }),
        Some(RPC_TIMEOUT),
    )
    .await
}

#[tauri::command]
pub async fn skc_prompt(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    session_id: String,
    prompt: Vec<Value>,
) -> Result<Value, String> {
    let conn = ensure_connected(&app, &state).await?;
    // Coding agent turns can run builds, tests, and wait for user permissions,
    // so prompts are bounded by cancellation rather than an arbitrary timeout.
    conn.request(
        "session/prompt",
        json!({ "sessionId": session_id, "prompt": prompt }),
        None,
    )
    .await
}

#[tauri::command]
pub async fn skc_cancel(
    state: tauri::State<'_, SkcState>,
    session_id: String,
) -> Result<(), String> {
    let conn = {
        let guard = state.conn.lock().await;
        guard.clone()
    };
    let Some(conn) = conn else {
        return Ok(());
    };
    if !conn.alive.load(Ordering::Acquire) {
        return Ok(());
    }
    conn.cancel_session_permissions(&session_id);
    // ACP specifies `session/cancel` as a JSON-RPC notification (no `id`).
    let _ = conn.notify("session/cancel", json!({ "sessionId": session_id }));
    Ok(())
}

#[tauri::command]
pub async fn skc_respond_permission(
    state: tauri::State<'_, SkcState>,
    request_id: String,
    outcome: Value,
) -> Result<(), String> {
    let conn = {
        let guard = state.conn.lock().await;
        guard.clone()
    };
    let conn = conn.ok_or_else(|| "skc ACP is not connected".to_string())?;
    conn.respond_permission(&request_id, outcome)
}

#[tauri::command]
pub async fn skc_list_models() -> Result<Vec<SkcModelItem>, String> {
    let bin = resolve_skc_bin().ok_or_else(|| "Sayknow-CLI (skc) is not installed.".to_string())?;
    let mut cmd = prepare_command(&bin);
    cmd.arg("--list-models")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let (models_res, logged_in_res) = tokio::join!(
        async {
            let output = tokio::time::timeout(MODELS_TIMEOUT, cmd.output())
                .await
                .map_err(|_| "skc --list-models timed out".to_string())?
                .map_err(|e| format!("failed to run skc --list-models: {e}"))?;
            if !output.status.success() {
                let err = String::from_utf8_lossy(&output.stderr);
                return Err(err.trim().to_string());
            }
            Ok(parse_list_models_output(&String::from_utf8_lossy(&output.stdout)))
        },
        list_logged_in_providers()
    );
    let items = models_res?;
    let logged_in = logged_in_res.ok();

    let mut local_candidates: Vec<String> = items
        .iter()
        .filter_map(|item| {
            let provider = item.id.split('/').next()?;
            local_provider_default_endpoint(provider)?;
            if logged_in
                .as_ref()
                .is_some_and(|auth| !auth.contains(provider))
            {
                return None;
            }
            Some(provider.to_string())
        })
        .collect();
    local_candidates.sort();
    local_candidates.dedup();

    let mut reachable_local = HashSet::new();
    for provider in local_candidates {
        if probe_local_provider(&provider).await {
            reachable_local.insert(provider);
        }
    }

    Ok(filter_usable_models(
        items,
        logged_in.as_ref(),
        &reachable_local,
    ))
}

/// Providers currently signed in to `skc` (active credentials in `agent.db`
/// plus authenticated `antigravity-acp` session state).
#[tauri::command]
pub async fn skc_logged_in_providers() -> Result<Vec<String>, String> {
    let mut ids: Vec<String> = list_logged_in_providers().await?.into_iter().collect();
    ids.sort();
    Ok(ids)
}

/// Providers the login helper can sign in to, with their display names.
#[tauri::command]
pub async fn skc_login_providers() -> Result<Vec<SkcLoginProvider>, String> {
    let mut cmd = login_cli_command()?;
    cmd.arg("list")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(VERSION_TIMEOUT * 4, cmd.output())
        .await
        .map_err(|_| "listing login providers timed out".to_string())?
        .map_err(|e| format!("failed to list login providers: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(login_error_detail(&err).unwrap_or_else(|| "failed to list login providers".to_string()));
    }
    Ok(parse_login_providers(&String::from_utf8_lossy(&output.stdout)))
}

/// Signs in to `provider` through skc's own login helper (browser OAuth or a
/// pasted API key), streaming its output as `skc:login-output` events. Input
/// it asks for arrives through `skc_login_input`.
///
/// The ACP process caches credentials in memory, so on success the bridge is
/// torn down and the next request starts a fresh `skc` that sees the new
/// provider. Returns whether a live bridge was restarted (the webview then
/// waits for `skc:disconnected` before re-attaching its session).
#[tauri::command]
pub async fn skc_login(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    provider: String,
) -> Result<bool, String> {
    if !is_valid_provider_id(&provider) {
        return Err(format!("Unknown provider: {provider}"));
    }
    let mut cmd = login_cli_command()?;
    cmd.args(["login", provider.as_str()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    struct LoginSlot<'a>(&'a StdMutex<Option<LoginHandle>>);
    impl Drop for LoginSlot<'_> {
        fn drop(&mut self) {
            if let Ok(mut slot) = self.0.lock() {
                slot.take();
            }
        }
    }

    let mut child = {
        let mut slot = state
            .login
            .lock()
            .map_err(|_| "login state is unavailable".to_string())?;
        if slot.is_some() {
            return Err("Another provider login is already in progress.".to_string());
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to start the login helper: {e}"))?;
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        if let Some(mut stdin) = child.stdin.take() {
            tokio::spawn(async move {
                while let Some(line) = stdin_rx.recv().await {
                    if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                        break;
                    }
                }
            });
        }
        *slot = Some(LoginHandle {
            pid: child.id(),
            stdin_tx,
        });
        child
    };
    let _slot = LoginSlot(&state.login);

    let stderr_tail = Arc::new(StdMutex::new(String::new()));
    let stdout_task = child
        .stdout
        .take()
        .map(|out| tokio::spawn(stream_login_output(out, app.clone(), None)));
    let stderr_task = child.stderr.take().map(|err| {
        tokio::spawn(stream_login_output(err, app.clone(), Some(Arc::clone(&stderr_tail))))
    });

    let status = match tokio::time::timeout(LOGIN_TIMEOUT, child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(e)) => return Err(format!("login failed: {e}")),
        Err(_) => {
            let _ = child.start_kill();
            return Err("Login timed out.".to_string());
        }
    };
    for task in [stdout_task, stderr_task].into_iter().flatten() {
        let _ = task.await;
    }
    if !status.success() {
        let tail = stderr_tail.lock().map(|t| t.clone()).unwrap_or_default();
        return Err(login_error_detail(&tail).unwrap_or_else(|| format!("Login exited with {status}")));
    }

    Ok(restart_bridge_after_auth_change(&app, &state, &provider))
}

/// Signs out of `provider` in `skc` and tears down any live ACP bridge so the
/// next session stops seeing removed credentials.
#[tauri::command]
pub async fn skc_logout(
    app: AppHandle,
    state: tauri::State<'_, SkcState>,
    provider: String,
) -> Result<bool, String> {
    if !is_valid_provider_id(&provider) {
        return Err(format!("Unknown provider: {provider}"));
    }
    let mut cmd = login_cli_command()?;
    cmd.args(["logout", provider.as_str()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(VERSION_TIMEOUT * 4, cmd.output())
        .await
        .map_err(|_| "provider sign-out timed out".to_string())?
        .map_err(|e| format!("failed to sign out: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(login_error_detail(&err)
            .unwrap_or_else(|| format!("Sign-out exited with {}", output.status)));
    }
    Ok(restart_bridge_after_auth_change(&app, &state, &provider))
}

/// Answers the login helper's current prompt (a pasted code or API key; an
/// empty line accepts its default).
#[tauri::command]
pub fn skc_login_input(state: tauri::State<'_, SkcState>, text: String) -> Result<(), String> {
    let slot = state
        .login
        .lock()
        .map_err(|_| "login state is unavailable".to_string())?;
    let handle = slot
        .as_ref()
        .ok_or_else(|| "No provider login is running.".to_string())?;
    let line: String = text.chars().filter(|c| *c != '\r' && *c != '\n').collect();
    handle
        .stdin_tx
        .send(format!("{line}\n"))
        .map_err(|_| "The login helper is no longer running.".to_string())
}

#[tauri::command]
pub fn skc_login_cancel(state: tauri::State<'_, SkcState>) {
    let pid = state
        .login
        .lock()
        .ok()
        .and_then(|slot| slot.as_ref().and_then(|h| h.pid));
    if let Some(pid) = pid {
        terminate_pid(pid);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OneshotRequest {
    pub request_id: String,
    pub system_prompt: String,
    pub user_prompt: String,
    pub model: Option<String>,
}

/// Runs a fast, tool-free, ephemeral `skc -p` completion.
#[tauri::command]
pub async fn skc_prompt_oneshot(
    state: tauri::State<'_, SkcState>,
    req: OneshotRequest,
) -> Result<String, String> {
    let bin = resolve_skc_bin().ok_or_else(|| "Sayknow-CLI (skc) is not installed.".to_string())?;
    let mut cmd = prepare_command(&bin);
    cmd.current_dir(std::env::temp_dir())
        .args([
            "-p",
            "--no-tools",
            "--no-session",
            "--no-rules",
            "--no-lsp",
            "--no-title",
            "--thinking",
            "minimal",
        ]);
    if let Some(model) = req.model.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        cmd.args(["--model", model]);
    }
    if !req.system_prompt.trim().is_empty() {
        cmd.args(["--system-prompt", &req.system_prompt]);
    }
    // Deliver the user prompt via stdin so inputs starting with `-` or `@` and
    // arbitrarily long texts are never misinterpreted by CLI flag/file parsing.
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to launch skc: {e}"))?;
    if let Some(pid) = child.id() {
        if let Ok(mut map) = state.oneshots.lock() {
            map.insert(req.request_id.clone(), pid);
        }
    }

    if let Some(mut stdin) = child.stdin.take() {
        let prompt_bytes = req.user_prompt.into_bytes();
        tokio::spawn(async move {
            let _ = stdin.write_all(&prompt_bytes).await;
            let _ = stdin.shutdown().await;
        });
    }

    let output = tokio::time::timeout(ONESHOT_TIMEOUT, child.wait_with_output()).await;
    if let Ok(mut map) = state.oneshots.lock() {
        map.remove(&req.request_id);
    }

    let output = output
        .map_err(|_| "skc translation timed out".to_string())?
        .map_err(|e| format!("skc translation failed: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(if detail.is_empty() {
            format!("skc exited with status {}", output.status)
        } else {
            detail
        });
    }

    let content = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if content.is_empty() {
        return Err("Empty response from skc".to_string());
    }
    Ok(content)
}

#[tauri::command]
pub fn skc_cancel_oneshot(state: tauri::State<'_, SkcState>, request_id: String) {
    let pid = state
        .oneshots
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&request_id));
    if let Some(pid) = pid {
        terminate_pid(pid);
    }
}

fn terminate_pid(pid: u32) {
    #[cfg(unix)]
    unsafe {
        let _ = libc::kill(pid as libc::pid_t, libc::SIGTERM);
    }
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

fn resolve_valid_cwd(cwd: &str) -> Result<String, String> {
    let trimmed = cwd.trim();
    let candidate = if trimmed.is_empty() {
        PathBuf::from(default_cwd())
    } else {
        PathBuf::from(trimmed)
    };
    if !candidate.is_absolute() {
        return Err(format!("workspace path must be absolute: {trimmed}"));
    }
    if !candidate.is_dir() {
        return Err(format!("workspace folder does not exist: {}", candidate.display()));
    }
    Ok(candidate.to_string_lossy().into_owned())
}

/// Gracefully closes the active ACP bridge and cancels any in-flight one-shot
/// or login processes when SayKnow Kit exits.
pub fn shutdown(app: &AppHandle) {
    let Some(state) = app.try_state::<SkcState>() else {
        return;
    };
    state.disconnect("app shutting down", true);
    if let Ok(mut map) = state.oneshots.lock() {
        for (_, pid) in map.drain() {
            terminate_pid(pid);
        }
    };
    if let Some(pid) = state.login.lock().ok().and_then(|slot| slot.as_ref().and_then(|h| h.pid)) {
        terminate_pid(pid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_connection() -> (Arc<AcpConnection>, mpsc::UnboundedReceiver<String>) {
        let (stdin_tx, stdin) = mpsc::unbounded_channel();
        let conn = Arc::new(AcpConnection {
            stdin_tx: StdMutex::new(Some(stdin_tx)),
            shutdown_tx: StdMutex::new(None),
            next_id: AtomicU64::new(1),
            pending: StdMutex::new(HashMap::new()),
            permissions: StdMutex::new(HashMap::new()),
            #[cfg(target_os = "macos")]
            terminals: Default::default(),
            alive: AtomicBool::new(true),
        });
        (conn, stdin)
    }

    /// A credential change, a reinstall or quitting must not wait out the minutes a
    /// first start may take, nor leave its commands running.
    #[tokio::test]
    async fn disconnecting_fails_the_handshake_and_stops_its_commands() {
        let (conn, _stdin) = test_connection();
        let state = SkcState::default();
        state.register(state.begin_start().unwrap(), &conn).unwrap();

        #[cfg(target_os = "macos")]
        let command = {
            let id = conn.terminals.handle("terminal/create", json!({ "command": "sleep 30" })).await.unwrap();
            let conn = Arc::clone(&conn);
            tokio::spawn(async move { conn.terminals.handle("terminal/wait_for_exit", id).await })
        };
        let waiting = Arc::clone(&conn);
        let handshake =
            tokio::spawn(async move { waiting.request("initialize", json!({}), Some(INIT_TIMEOUT)).await });
        while conn.pending.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }

        // Quitting and signing in both come while `conn` is locked by the start.
        let _starting = state.conn.lock().await;
        assert!(state.disconnect("credentials changed", false));
        let soon = Duration::from_secs(5);
        let result = tokio::time::timeout(soon, handshake).await.unwrap().unwrap();
        assert_eq!(result, Err("credentials changed".to_string()));
        assert!(!state.disconnect("again", false));
        assert!(conn.request("session/new", json!({}), None).await.is_err());
        #[cfg(target_os = "macos")]
        assert_eq!(tokio::time::timeout(soon, command).await.unwrap().unwrap().unwrap()["signal"], "9");
    }

    #[tokio::test]
    async fn a_start_overtaken_by_a_disconnect_is_dropped_and_none_begins_after_quitting() {
        let state = SkcState::default();
        let (conn, _stdin) = test_connection();
        let start = state.begin_start().unwrap();
        assert!(!state.disconnect("credentials changed", false));
        assert!(state.register(start, &conn).is_err());
        assert!(!conn.alive.load(Ordering::Acquire));

        let start = state.begin_start().unwrap();
        state.disconnect("app shutting down", true);
        let (late, _stdin) = test_connection();
        assert!(state.register(start, &late).is_err());
        assert!(!late.alive.load(Ordering::Acquire));
        assert!(state.begin_start().is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn skc_is_started_without_its_login_shell_check() {
        let command = prepare_command(Path::new("/x/skc"));
        let value = command.as_std().get_envs().find(|(key, _)| *key == "SKC_SKIP_NOFILE_CHECK");
        assert_eq!(value.unwrap().1.unwrap(), "1");
    }

    #[test]
    fn classifies_jsonrpc_responses_notifications_and_server_requests() {
        assert_eq!(
            classify_wire_message(json!({ "jsonrpc": "2.0", "id": 7, "result": { "ok": true } })),
            WireMessage::Response {
                id: 7,
                result: Some(json!({ "ok": true })),
                error: None,
            }
        );

        assert_eq!(
            classify_wire_message(json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": { "sessionId": "s1" }
            })),
            WireMessage::Notification {
                method: "session/update".into(),
                params: json!({ "sessionId": "s1" }),
            }
        );

        assert_eq!(
            classify_wire_message(json!({
                "jsonrpc": "2.0",
                "id": "perm-1",
                "method": "session/request_permission",
                "params": { "sessionId": "s1", "options": [] }
            })),
            WireMessage::ServerRequest {
                id: json!("perm-1"),
                method: "session/request_permission".into(),
                params: json!({ "sessionId": "s1", "options": [] }),
            }
        );
    }

    #[test]
    fn enriches_child_path_with_binary_parent_first_and_deduplicates() {
        let bin = PathBuf::from("/Users/test/.bun/bin/skc");
        let home = PathBuf::from("/Users/test");
        let existing = std::env::join_paths([
            PathBuf::from("/usr/bin"),
            PathBuf::from("/Users/test/.bun/bin"),
        ])
        .unwrap();
        let joined = build_child_path(bin.parent(), Some(&existing), Some(&home));
        let parts: Vec<PathBuf> = std::env::split_paths(&joined).collect();
        assert_eq!(parts[0], PathBuf::from("/Users/test/.bun/bin"));
        assert_eq!(
            parts.iter().filter(|p| *p == Path::new("/Users/test/.bun/bin")).count(),
            1
        );
    }

    #[test]
    fn parses_skc_version_banners() {
        assert_eq!(parse_skc_version("skc/0.9.6\n"), Some("0.9.6".into()));
        assert_eq!(parse_skc_version("skc v0.9.6\n"), Some("0.9.6".into()));
        assert_eq!(parse_skc_version("  \n"), None);
    }

    #[test]
    fn sanitizes_ansi_escapes_and_control_bytes_from_installer_output() {
        assert_eq!(
            sanitize_output_line("\x1b[32mInstalled\x1b[0m sayknow-cli@0.9.6\x07"),
            "Installed sayknow-cli@0.9.6"
        );
        assert_eq!(
            sanitize_output_line("\x1b]0;bun\x07  downloading...  "),
            "downloading..."
        );
        assert_eq!(sanitize_output_line("\x1b[2K\x1b[1G   "), "");
    }

    #[test]
    fn keeps_line_breaks_when_stripping_streamed_login_output() {
        assert_eq!(
            strip_terminal_codes("\x1b[32mOpen this URL:\x1b[0m\r\nhttps://x.test\nPaste key: ", true),
            "Open this URL:\nhttps://x.test\nPaste key: "
        );
    }

    #[test]
    fn parses_only_the_provider_models_table() {
        let sample = "\
Canonical models
canonical                             selected                                        variants  context  max-out
claude-opus-4-6                       anthropic/claude-opus-4-6                       10        1M       128K
grok-4.3                              cursor/grok-4.3                                 2         1M       30K

Provider models
provider            model                                 context  max-out  thinking                           images
anthropic           other                                 1        1        -                                  no
anthropic           claude-opus-4-6                       1M       128K     minimal,low,medium,high,max        yes
lm-studio           liquid/lfm2-24b-a2b                   33K      8.2K     -                                  no
lm-studio           text-embedding-nomic-embed-text-v1.5  33K      8.2K     -                                  no
anthropic           claude-opus-4-6                       1M       128K     minimal,low,medium,high,max        yes
openai-codex        gpt-5.5                               272K     128K     low,medium,high,xhigh              yes
";
        let items = parse_list_models_output(sample);
        assert_eq!(
            items,
            vec![
                SkcModelItem {
                    id: "anthropic/claude-opus-4-6".into(),
                    name: "claude-opus-4-6".into(),
                    context_length: Some(1_000_000),
                },
                SkcModelItem {
                    id: "lm-studio/liquid/lfm2-24b-a2b".into(),
                    name: "liquid/lfm2-24b-a2b".into(),
                    context_length: Some(33_000),
                },
                SkcModelItem {
                    id: "openai-codex/gpt-5.5".into(),
                    name: "gpt-5.5".into(),
                    context_length: Some(272_000),
                },
            ]
        );
        assert!(parse_list_models_output("No models available. Set API keys in environment variables.\n").is_empty());
    }

    #[test]
    fn parses_logged_in_providers_from_status_output() {
        let sample = "\
Logged-in providers:

  zai                  (api key)
  openai-codex         (expires 12/28/2026, 5:51:02 PM)
  anthropic            (expired)
  --bad                (api key)
";
        assert_eq!(
            parse_logged_in_providers(sample),
            vec!["zai", "openai-codex", "anthropic"]
        );
        assert!(parse_logged_in_providers("No credentials stored.\nUse 'bunx @sayknow-cli/ai login' to authenticate.\n").is_empty());
    }

    #[test]
    fn filters_out_unlogged_or_unreachable_local_providers() {
        let items = vec![
            SkcModelItem {
                id: "anthropic/claude-opus-4-6".into(),
                name: "claude-opus-4-6".into(),
                context_length: Some(1_000_000),
            },
            SkcModelItem {
                id: "lm-studio/zai-org/glm-4.7-flash".into(),
                name: "zai-org/glm-4.7-flash".into(),
                context_length: Some(128_000),
            },
            SkcModelItem {
                id: "ollama/qwen3:8b".into(),
                name: "qwen3:8b".into(),
                context_length: Some(128_000),
            },
        ];
        let logged_in: HashSet<String> = ["anthropic".into(), "ollama".into()].into_iter().collect();
        // Neither local server is reachable: both lm-studio and ollama are dropped.
        let empty_local = HashSet::new();
        let kept = filter_usable_models(items.clone(), Some(&logged_in), &empty_local);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, "anthropic/claude-opus-4-6");

        // Both servers reachable, but only ollama is logged in: lm-studio stays excluded.
        let both_local: HashSet<String> = ["lm-studio".into(), "ollama".into()].into_iter().collect();
        let kept = filter_usable_models(items, Some(&logged_in), &both_local);
        assert_eq!(
            kept.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["anthropic/claude-opus-4-6", "ollama/qwen3:8b"]
        );
    }

    #[test]
    fn parses_host_and_port_for_local_provider_endpoints() {
        assert_eq!(
            parse_host_port("http://127.0.0.1:1234/v1"),
            Some(("127.0.0.1".into(), 1234))
        );
        assert_eq!(
            parse_host_port("http://localhost:11434"),
            Some(("localhost".into(), 11434))
        );
        assert_eq!(
            parse_host_port("https://ollama.internal/v1"),
            Some(("ollama.internal".into(), 443))
        );
        assert_eq!(
            parse_host_port("http://[::1]:8080/v1"),
            Some(("::1".into(), 8080))
        );
        assert_eq!(parse_host_port("not-a-url"), None);
    }

    #[test]
    fn parses_login_providers_and_rejects_flag_like_ids() {
        let sample = "\
Available providers:

  anthropic            Anthropic (Claude Pro/Max)
  xiaomi-token-plan-sgp Xiaomi Token Plan (Singapore)
  --evil               Not a provider
";
        assert_eq!(
            parse_login_providers(sample),
            vec![
                SkcLoginProvider {
                    id: "anthropic".into(),
                    name: "Anthropic (Claude Pro/Max)".into(),
                },
                SkcLoginProvider {
                    id: "xiaomi-token-plan-sgp".into(),
                    name: "Xiaomi Token Plan (Singapore)".into(),
                },
            ]
        );
        assert!(is_valid_provider_id("openai-codex"));
        assert!(!is_valid_provider_id("-p"));
        assert!(!is_valid_provider_id("Anthropic"));
        assert!(!is_valid_provider_id("a b"));
        assert!(!is_valid_provider_id(""));
    }

    #[test]
    fn finds_the_login_helper_next_to_the_installed_coding_agent() {
        let real = Path::new("/opt/bun/node_modules/@sayknow-cli/coding-agent/bin/skc.js");
        let home = Path::new("/Users/me");
        let global = home.join(".bun/install/global/node_modules/@sayknow-cli");
        assert_eq!(
            login_cli_candidates(Some(real), Some(home)),
            vec![
                PathBuf::from("/opt/bun/node_modules/@sayknow-cli/coding-agent/node_modules/@sayknow-cli/ai/src/cli.ts"),
                PathBuf::from("/opt/bun/node_modules/@sayknow-cli/ai/src/cli.ts"),
                global.join("coding-agent/node_modules/@sayknow-cli/ai/src/cli.ts"),
                global.join("ai/src/cli.ts"),
            ]
        );
        // A compiled or unrelated `skc` only falls back to the default bun global dir.
        assert_eq!(
            login_cli_candidates(Some(Path::new("/usr/local/bin/skc")), Some(home)).len(),
            2
        );
    }

    #[test]
    fn reports_the_login_helpers_last_error_line() {
        assert_eq!(
            login_error_detail("Logging in…\nError: Login cancelled\n\n").as_deref(),
            Some("Login cancelled")
        );
        assert_eq!(login_error_detail("  \n"), None);
    }

    #[tokio::test]
    #[ignore = "Runs the installed Sayknow-CLI; read-only (lists models and login providers)"]
    async fn live_installed_skc_lists_models_and_login_providers() {
        let models = skc_list_models().await.expect("skc --list-models");
        let providers = skc_login_providers().await.expect("login helper list");
        println!("{} models, {} login providers", models.len(), providers.len());
        assert!(providers.iter().any(|p| p.id == "anthropic"));
        assert!(models.iter().all(|m| m.id.contains('/') && m.context_length.is_none_or(|n| n > 1)));
    }

    #[test]
    fn builds_cancel_as_jsonrpc_notification_without_id() {
        let frame = build_notification_frame("session/cancel", json!({ "sessionId": "s1" }));
        assert_eq!(frame.get("jsonrpc"), Some(&json!("2.0")));
        assert_eq!(frame.get("method"), Some(&json!("session/cancel")));
        assert_eq!(frame.get("id"), None);
        assert_eq!(
            classify_wire_message(frame),
            WireMessage::Notification {
                method: "session/cancel".into(),
                params: json!({ "sessionId": "s1" }),
            }
        );
    }

    #[test]
    fn formats_rpc_errors_with_details() {
        let err = json!({
            "code": -32000,
            "message": "Authentication required",
            "data": { "details": "No provider credentials" }
        });
        assert_eq!(
            format_rpc_error(&err),
            "Authentication required: No provider credentials"
        );
    }
}
