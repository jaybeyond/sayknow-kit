//! Read-only access to Orca terminals for terminal-watch schedules.
//!
//! The app — never a model — runs exactly two fixed `orca` subcommands
//! (`terminal list`, `terminal read --screen`) without a shell. Nothing here
//! can send input, so a scheduled run sees a terminal but cannot act on it.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;
use tokio::process::Command;

const TIMEOUT: Duration = Duration::from_secs(15);
/// Rendered screen sent to the model, from the bottom up.
const MAX_SCREEN_CHARS: usize = 16_000;
const ORCA_APP_BIN: &str = "Contents/Resources/bin/orca";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaTerminal {
    pub handle: String,
    pub title: String,
    pub worktree_path: String,
}

/// Runtime-issued handles look like `term_<uuid>`; anything else never reaches argv.
pub fn valid_handle(handle: &str) -> bool {
    handle.strip_prefix("term_").is_some_and(|id| {
        (1..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
    })
}

fn orca_bin() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let apps = [
        Some(PathBuf::from("/Applications")),
        home.map(|h| h.join("Applications")),
    ];
    apps.into_iter()
        .flatten()
        .map(|dir| dir.join("Orca.app").join(ORCA_APP_BIN))
        .chain(std::env::var_os("PATH").into_iter().flat_map(|p| {
            std::env::split_paths(&p)
                .map(|d| d.join("orca"))
                .collect::<Vec<_>>()
        }))
        .find(|p| p.is_file())
}

async fn orca_json(args: &[&str]) -> Result<serde_json::Value, String> {
    let bin = orca_bin().ok_or("orca_missing")?;
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(TIMEOUT, cmd.output())
        .await
        .map_err(|_| "orca_timeout")?
        .map_err(|_| "orca_missing")?;
    let mut value: serde_json::Value =
        serde_json::from_slice(&out.stdout).map_err(|_| "orca_unavailable")?;
    if value["ok"] != true {
        return Err("orca_unavailable".into());
    }
    Ok(value["result"].take())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListedTerminal {
    handle: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    worktree_path: String,
    #[serde(default)]
    verdict: String,
}

fn live_terminals(mut result: serde_json::Value) -> Vec<OrcaTerminal> {
    let listed: Vec<ListedTerminal> =
        serde_json::from_value(result["terminals"].take()).unwrap_or_default();
    listed
        .into_iter()
        .filter(|t| t.verdict == "live" && valid_handle(&t.handle))
        .map(|t| OrcaTerminal {
            handle: t.handle,
            title: t.title,
            worktree_path: t.worktree_path,
        })
        .collect()
}

/// The last `MAX_SCREEN_CHARS` of the rendered screen, blank tail trimmed.
fn screen_text(result: &serde_json::Value) -> Option<String> {
    let terminal = &result["terminal"];
    if terminal["status"] == "exited" {
        return None;
    }
    let lines: Vec<&str> = terminal["tail"]
        .as_array()?
        .iter()
        .filter_map(|l| l.as_str())
        .collect();
    let text = lines.join("\n");
    let text = text.trim_end();
    let skip = text.chars().count().saturating_sub(MAX_SCREEN_CHARS);
    Some(text.chars().skip(skip).collect())
}

/// Live Orca terminals, in Orca's own order.
#[tauri::command]
pub async fn orca_terminal_list() -> Result<Vec<OrcaTerminal>, String> {
    Ok(live_terminals(
        orca_json(&["terminal", "list", "--json"]).await?,
    ))
}

/// What one terminal renders right now. `terminal_gone` when it no longer exists.
#[tauri::command]
pub async fn orca_terminal_screen(handle: String) -> Result<String, String> {
    if !valid_handle(&handle) {
        return Err("terminal_gone".into());
    }
    let result = orca_json(&[
        "terminal",
        "read",
        "--terminal",
        &handle,
        "--screen",
        "--json",
    ])
    .await
    .map_err(|e| {
        if e == "orca_unavailable" {
            "terminal_gone".to_string()
        } else {
            e
        }
    })?;
    screen_text(&result).ok_or_else(|| "terminal_gone".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_only_runtime_handles() {
        assert!(valid_handle("term_671df007-ee60-49d3-a202-613871392684"));
        for bad in [
            "",
            "term_",
            "671df007",
            "term_x;rm",
            "term_--screen",
            "--term_ab",
            "term_ab cd",
        ] {
            assert!(!valid_handle(bad), "{bad}");
        }
    }

    #[test]
    fn lists_live_terminals_only() {
        let result = json!({ "terminals": [
            { "handle": "term_ab", "title": "a", "worktreePath": "/x", "verdict": "live" },
            { "handle": "term_cd", "title": "b", "verdict": "exited" },
            { "handle": "evil", "title": "c", "verdict": "live" },
        ]});
        assert_eq!(
            live_terminals(result),
            vec![OrcaTerminal {
                handle: "term_ab".into(),
                title: "a".into(),
                worktree_path: "/x".into()
            }]
        );
    }

    #[test]
    fn keeps_the_bottom_of_the_screen() {
        let long = "x".repeat(MAX_SCREEN_CHARS);
        let result =
            json!({ "terminal": { "status": "running", "tail": ["top", long, "bottom", "", ""] } });
        let text = screen_text(&result).unwrap();
        assert_eq!(text.chars().count(), MAX_SCREEN_CHARS);
        assert!(text.ends_with("\nbottom"));
        assert_eq!(
            screen_text(&json!({ "terminal": { "status": "exited", "tail": [] } })),
            None
        );
    }
}
