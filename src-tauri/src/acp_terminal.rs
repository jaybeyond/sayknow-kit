//! ACP `terminal/*`: runs the agent's shell commands as children of this app.
//!
//! macOS names the program at the root of a process tree in its permission
//! prompts. A command spawned here is our own child, so a prompt carries our
//! name whichever broker the session's host runs under: our scoped one (see
//! `skc.rs`), or another program's when we attach to a session it has open.

use std::collections::HashMap;
use std::io::Read;
use std::os::unix::process::ExitStatusExt;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};

pub const METHODS: [&str; 5] = [
    "terminal/create",
    "terminal/output",
    "terminal/wait_for_exit",
    "terminal/kill",
    "terminal/release",
];

const DEFAULT_OUTPUT_LIMIT: usize = 1024 * 1024;
/// How long to wait for the last output after exit. A command that left a
/// background process holding the pipe would otherwise never report its exit.
const DRAIN_GRACE: Duration = Duration::from_millis(300);

#[derive(Deserialize)]
struct EnvVar {
    name: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateParams {
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: Vec<EnvVar>,
    cwd: Option<String>,
    output_byte_limit: Option<usize>,
}

/// Keeps the newest `limit` bytes, as ACP asks.
struct Output {
    bytes: Vec<u8>,
    limit: usize,
    truncated: bool,
}

impl Output {
    fn push(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        if self.bytes.len() > self.limit {
            let mut cut = self.bytes.len() - self.limit;
            // Never start in the middle of a UTF-8 character.
            while self.bytes.get(cut).is_some_and(|b| b & 0xC0 == 0x80) {
                cut += 1;
            }
            self.bytes.drain(..cut);
            self.truncated = true;
        }
    }
}

struct Terminal {
    pid: i32,
    output: Arc<Mutex<Output>>,
    exit: watch::Receiver<Option<Value>>,
    /// Set as soon as the shell is reaped; `exit` follows once its output is drained.
    reaped: Arc<AtomicBool>,
}

impl Terminal {
    fn kill(&self) {
        // Once it has exited the pid may already belong to something else, and what
        // is left of its group was put in the background on purpose.
        if !self.reaped.load(Ordering::Acquire) {
            unsafe {
                libc::kill(-self.pid, libc::SIGKILL);
            }
        }
    }
}

#[derive(Default)]
struct Running {
    by_id: HashMap<String, Terminal>,
    /// Set by `kill_all`: a create still on its way must not outlive the connection.
    closed: bool,
}

#[derive(Default)]
pub struct Terminals(Mutex<Running>);

impl Terminals {
    /// Answers one `terminal/*` request. Must run inside the tokio runtime.
    pub async fn handle(&self, method: &str, params: Value) -> Result<Value, String> {
        if method == "terminal/create" {
            let params = serde_json::from_value(params).map_err(|e| e.to_string())?;
            return self.create(params);
        }
        let id = params
            .get("terminalId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let unknown = || format!("unknown terminal: {id}");
        match method {
            "terminal/output" => {
                let running = self.0.lock().map_err(|e| e.to_string())?;
                let terminal = running.by_id.get(id).ok_or_else(unknown)?;
                let exit = terminal.exit.borrow().clone();
                let output = terminal.output.lock().map_err(|e| e.to_string())?;
                Ok(json!({
                    "output": String::from_utf8_lossy(&output.bytes),
                    "truncated": output.truncated,
                    "exitStatus": exit,
                }))
            }
            "terminal/wait_for_exit" => {
                let mut exit = {
                    let running = self.0.lock().map_err(|e| e.to_string())?;
                    running.by_id.get(id).ok_or_else(unknown)?.exit.clone()
                };
                let status = exit
                    .wait_for(Option::is_some)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(status.clone().unwrap_or(Value::Null))
            }
            "terminal/kill" => {
                let running = self.0.lock().map_err(|e| e.to_string())?;
                running.by_id.get(id).ok_or_else(unknown)?.kill();
                Ok(json!({}))
            }
            "terminal/release" => {
                let mut running = self.0.lock().map_err(|e| e.to_string())?;
                running.by_id.remove(id).ok_or_else(unknown)?.kill();
                Ok(json!({}))
            }
            _ => Err(format!("Method not found: {method}")),
        }
    }

    pub fn kill_all(&self) {
        if let Ok(mut running) = self.0.lock() {
            running.closed = true;
            for (_, terminal) in running.by_id.drain() {
                terminal.kill();
            }
        }
    }

    fn create(&self, params: CreateParams) -> Result<Value, String> {
        // Checked again below. The lock is not kept while the command starts: macOS may hold
        // that for a permission prompt, and quitting must not wait for it.
        if self.0.lock().map_err(|e| e.to_string())?.closed {
            return Err("connection closed".into());
        }
        // skc sends a whole shell line without args; plain ACP agents send argv.
        let mut command = if params.args.is_empty() {
            let mut shell = tokio::process::Command::new("/bin/bash");
            shell.arg("-c").arg(&params.command);
            shell
        } else {
            let mut program = tokio::process::Command::new(&params.command);
            program.args(&params.args);
            program
        };
        command.env("PATH", crate::skc::child_path());
        command.envs(params.env.into_iter().map(|var| (var.name, var.value)));
        if let Some(cwd) = params.cwd {
            command.current_dir(cwd);
        }
        // One pipe for both streams keeps their lines in order.
        let (mut reader, writer) = std::io::pipe().map_err(|e| e.to_string())?;
        command
            .stdin(Stdio::null())
            .stdout(writer.try_clone().map_err(|e| e.to_string())?)
            .stderr(writer)
            .process_group(0);
        let mut child = command
            .spawn()
            .map_err(|e| format!("failed to run command: {e}"))?;
        // Still holds our copies of the pipe's write end; EOF needs them gone.
        drop(command);
        let pid = child
            .id()
            .ok_or("command exited before it could be tracked")? as i32;

        let output = Arc::new(Mutex::new(Output {
            bytes: Vec::new(),
            limit: params.output_byte_limit.unwrap_or(DEFAULT_OUTPUT_LIMIT),
            truncated: false,
        }));
        let (eof_tx, eof_rx) = oneshot::channel::<()>();
        let sink = Arc::clone(&output);
        std::thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            while let Ok(read) = reader.read(&mut chunk) {
                if read == 0 {
                    break;
                }
                if let Ok(mut output) = sink.lock() {
                    output.push(&chunk[..read]);
                }
            }
            let _ = eof_tx.send(());
        });

        let (exit_tx, exit) = watch::channel(None);
        let reaped = Arc::new(AtomicBool::new(false));
        let reaped_flag = Arc::clone(&reaped);
        tokio::spawn(async move {
            let status = child.wait().await;
            reaped_flag.store(true, Ordering::Release);
            let _ = tokio::time::timeout(DRAIN_GRACE, eof_rx).await;
            let (code, signal) = match status {
                Ok(status) => (status.code(), status.signal().map(|s| s.to_string())),
                Err(_) => (None, None),
            };
            exit_tx.send_replace(Some(json!({ "exitCode": code, "signal": signal })));
        });

        let id = uuid::Uuid::new_v4().to_string();
        let terminal = Terminal {
            pid,
            output,
            exit,
            reaped,
        };
        let mut running = self.0.lock().map_err(|e| e.to_string())?;
        if running.closed {
            terminal.kill();
            return Err("connection closed".into());
        }
        running.by_id.insert(id.clone(), terminal);
        Ok(json!({ "terminalId": id }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn start(terminals: &Terminals, params: Value) -> Value {
        let created = terminals.handle("terminal/create", params).await.unwrap();
        json!({ "terminalId": created["terminalId"] })
    }

    #[tokio::test]
    async fn runs_a_shell_line_and_reports_ordered_output_and_exit_code() {
        let terminals = Terminals::default();
        let id = start(
            &terminals,
            json!({
                "command": "echo \"$GREETING\"; echo err >&2; pwd; exit 3",
                "env": [{ "name": "GREETING", "value": "안녕" }],
                "cwd": "/usr",
            }),
        )
        .await;
        let exit = terminals
            .handle("terminal/wait_for_exit", id.clone())
            .await
            .unwrap();
        assert_eq!(exit, json!({ "exitCode": 3, "signal": null }));
        let output = terminals
            .handle("terminal/output", id.clone())
            .await
            .unwrap();
        assert_eq!(output["output"], "안녕\nerr\n/usr\n");
        assert_eq!(output["truncated"], false);
        terminals
            .handle("terminal/release", id.clone())
            .await
            .unwrap();
        assert!(terminals.handle("terminal/output", id).await.is_err());
    }

    #[tokio::test]
    async fn kill_stops_the_whole_group_and_keeps_output_readable() {
        let terminals = Terminals::default();
        let id = start(
            &terminals,
            json!({ "command": "echo started; sleep 30 | cat" }),
        )
        .await;
        while terminals
            .handle("terminal/output", id.clone())
            .await
            .unwrap()["output"]
            != "started\n"
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        terminals.handle("terminal/kill", id.clone()).await.unwrap();
        let wait = terminals.handle("terminal/wait_for_exit", id.clone());
        let exit = tokio::time::timeout(Duration::from_secs(5), wait)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(exit, json!({ "exitCode": null, "signal": "9" }));
        let output = terminals.handle("terminal/output", id).await.unwrap();
        assert_eq!(output["output"], "started\n");
    }

    #[tokio::test]
    async fn a_background_process_does_not_hold_up_the_exit() {
        let terminals = Terminals::default();
        let id = start(&terminals, json!({ "command": "sleep 3 & echo done" })).await;
        let wait = terminals.handle("terminal/wait_for_exit", id);
        let exit = tokio::time::timeout(Duration::from_secs(2), wait)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(exit["exitCode"], 0);
    }

    #[tokio::test]
    async fn arguments_reach_the_program_without_a_shell() {
        let terminals = Terminals::default();
        let id = start(
            &terminals,
            json!({ "command": "/bin/echo", "args": ["$HOME; echo no", "b"] }),
        )
        .await;
        terminals
            .handle("terminal/wait_for_exit", id.clone())
            .await
            .unwrap();
        let output = terminals.handle("terminal/output", id).await.unwrap();
        assert_eq!(output["output"], "$HOME; echo no b\n");
    }

    #[tokio::test]
    async fn a_byte_limit_keeps_the_end_and_says_so() {
        let terminals = Terminals::default();
        let id = start(
            &terminals,
            json!({ "command": "printf 1234567890", "outputByteLimit": 4 }),
        )
        .await;
        terminals
            .handle("terminal/wait_for_exit", id.clone())
            .await
            .unwrap();
        let output = terminals.handle("terminal/output", id).await.unwrap();
        assert_eq!(output["output"], "7890");
        assert_eq!(output["truncated"], true);
    }

    #[tokio::test]
    async fn releasing_or_closing_stops_what_is_still_running() {
        let terminals = Terminals::default();
        for close in [false, true] {
            let id = start(&terminals, json!({ "command": "sleep 30 | cat" })).await;
            let mut exit = terminals.0.lock().unwrap().by_id[id["terminalId"].as_str().unwrap()]
                .exit
                .clone();
            if close {
                terminals.kill_all();
            } else {
                terminals.handle("terminal/release", id).await.unwrap();
            }
            let status =
                tokio::time::timeout(Duration::from_secs(5), exit.wait_for(Option::is_some));
            assert_eq!(
                status.await.unwrap().unwrap().as_ref().unwrap()["signal"],
                "9"
            );
        }
    }

    /// Released while the shell is gone but its exit is not reported yet: the
    /// server it started must live on.
    #[tokio::test]
    async fn releasing_a_finished_shell_leaves_its_background_process_alone() {
        let terminals = Terminals::default();
        let id = start(&terminals, json!({ "command": "sleep 30 & echo $!" })).await;
        let key = id["terminalId"].as_str().unwrap();
        let reaped = Arc::clone(&terminals.0.lock().unwrap().by_id[key].reaped);
        let exit = terminals.0.lock().unwrap().by_id[key].exit.clone();
        while !reaped.load(Ordering::Acquire) {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(
            exit.borrow().is_none(),
            "the exit is still waiting for the pipe"
        );
        let mut background = String::new();
        while background.is_empty() {
            tokio::time::sleep(Duration::from_millis(1)).await;
            let output = terminals
                .handle("terminal/output", id.clone())
                .await
                .unwrap();
            background = output["output"].as_str().unwrap().trim().to_string();
        }
        terminals.handle("terminal/release", id).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let pid: i32 = background.parse().unwrap();
        assert_eq!(
            unsafe { libc::kill(pid, libc::SIGKILL) },
            0,
            "it was killed with the shell"
        );
    }

    #[tokio::test]
    async fn nothing_runs_once_the_connection_is_closed() {
        let terminals = Terminals::default();
        terminals.kill_all();
        let marker = std::env::temp_dir().join(format!("skc-terminal-{}", uuid::Uuid::new_v4()));
        let command = format!("touch {}", marker.display());
        assert!(terminals
            .handle("terminal/create", json!({ "command": command }))
            .await
            .is_err());
        assert!(terminals.0.lock().unwrap().by_id.is_empty());
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!marker.exists(), "the command ran");
    }

    #[tokio::test]
    async fn failures_are_answered_not_swallowed() {
        let terminals = Terminals::default();
        for params in [
            json!({ "command": "true", "cwd": "/no/such/folder" }),
            json!({ "command": "/no/such/program", "args": ["x"] }),
            json!({ "args": [] }),
        ] {
            assert!(terminals.handle("terminal/create", params).await.is_err());
        }
        for method in ["output", "wait_for_exit", "kill", "release"] {
            let params = json!({ "terminalId": "missing" });
            let error = terminals
                .handle(&format!("terminal/{method}"), params)
                .await
                .unwrap_err();
            assert_eq!(error, "unknown terminal: missing");
        }
    }

    #[test]
    fn output_keeps_the_newest_bytes_on_a_character_boundary() {
        let mut output = Output {
            bytes: Vec::new(),
            limit: 4,
            truncated: false,
        };
        output.push("가나".as_bytes());
        assert_eq!(output.bytes, "나".as_bytes());
        assert!(output.truncated);
    }
}
