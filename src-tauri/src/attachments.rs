//! Native attachment picker and bounded file reader for drag-and-drop and the
//! composer attach button.
//!
//! Only paths explicitly authorized by an OS drag-and-drop onto our window or
//! by our native file picker may be read, so the webview never gains an
//! arbitrary filesystem read primitive.

use std::collections::{HashSet, VecDeque};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, State};

/// Cap on source image size before the webview downscales it on a canvas.
pub const MAX_IMAGE_SOURCE_BYTES: u64 = 20 * 1024 * 1024;
/// Cap on UTF-8 text read inline from a single attached file.
pub const MAX_TEXT_BYTES: usize = 128 * 1024;
/// Bound on remembered authorized paths so long sessions do not grow unbounded.
const MAX_AUTHORIZED_PATHS: usize = 512;

#[derive(Default)]
pub struct AttachmentState {
    inner: Mutex<AuthorizedPaths>,
}

#[derive(Default)]
struct AuthorizedPaths {
    set: HashSet<PathBuf>,
    order: VecDeque<PathBuf>,
}

impl AuthorizedPaths {
    fn insert(&mut self, path: PathBuf) {
        if self.set.insert(path.clone()) {
            self.order.push_back(path);
            while self.order.len() > MAX_AUTHORIZED_PATHS {
                if let Some(evicted) = self.order.pop_front() {
                    self.set.remove(&evicted);
                }
            }
        }
    }

    fn contains(&self, path: &Path) -> bool {
        if self.set.contains(path) {
            return true;
        }
        std::fs::canonicalize(path)
            .ok()
            .is_some_and(|canon| self.set.contains(&canon))
    }
}

impl AttachmentState {
    pub fn allow_paths(&self, paths: &[PathBuf]) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        for path in paths {
            guard.insert(path.clone());
            if let Ok(canon) = std::fs::canonicalize(path) {
                guard.insert(canon);
            }
        }
    }

    pub fn is_allowed(&self, path: &Path) -> bool {
        self.inner
            .lock()
            .map(|guard| guard.contains(path))
            .unwrap_or(false)
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ReadAttachmentOutcome {
    #[serde(rename_all = "camelCase")]
    Image {
        path: String,
        name: String,
        mime_type: String,
        size: u64,
        data: String,
    },
    #[serde(rename_all = "camelCase")]
    File {
        path: String,
        name: String,
        mime_type: String,
        size: u64,
        is_directory: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        truncated: bool,
    },
    #[serde(rename_all = "camelCase")]
    Rejected {
        path: String,
        name: String,
        reason: String,
    },
}

fn display_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

fn detect_image_mime(header: &[u8], path: &Path) -> Option<&'static str> {
    if header.len() >= 8 && &header[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("image/png");
    }
    if header.len() >= 3 && header[0] == 0xFF && header[1] == 0xD8 && header[2] == 0xFF {
        return Some("image/jpeg");
    }
    if header.len() >= 6 && (&header[..6] == b"GIF87a" || &header[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if header.len() >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    // Fallback to extension only if the file is non-empty and header wasn't matched.
    let _ = path;
    None
}

fn guess_mime_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("json" | "jsonc") => "application/json",
        Some("md" | "markdown" | "mdx") => "text/markdown",
        Some("ts" | "tsx" | "mts" | "cts") => "text/typescript",
        Some("js" | "jsx" | "mjs" | "cjs") => "text/javascript",
        Some("rs") => "text/x-rust",
        Some("py") => "text/x-python",
        Some("go") => "text/x-go",
        Some("java") => "text/x-java",
        Some("c" | "h") => "text/x-c",
        Some("cc" | "cpp" | "cxx" | "hpp") => "text/x-c++",
        Some("swift") => "text/x-swift",
        Some("kt" | "kts") => "text/x-kotlin",
        Some("rb") => "text/x-ruby",
        Some("php") => "text/x-php",
        Some("html" | "htm") => "text/html",
        Some("css" | "scss" | "less") => "text/css",
        Some("xml" | "plist") => "application/xml",
        Some("yaml" | "yml") => "text/yaml",
        Some("toml") => "application/toml",
        Some("csv") => "text/csv",
        Some("tsv") => "text/tab-separated-values",
        Some("sql") => "application/sql",
        Some("sh" | "bash" | "zsh") => "text/x-shellscript",
        Some("txt" | "log" | "env" | "ini" | "cfg" | "conf") => "text/plain",
        Some("zip") => "application/zip",
        Some("gz" | "tgz") => "application/gzip",
        Some("tar") => "application/x-tar",
        _ => "application/octet-stream",
    }
}

/// Decode a possibly-truncated byte slice as UTF-8 text. Returns `None` if the
/// payload contains NUL bytes or genuine invalid UTF-8 (indicating a binary file).
fn decode_utf8_text(bytes: &[u8], truncated: bool) -> Option<String> {
    if bytes.contains(&0) {
        return None;
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => Some(s.to_string()),
        Err(err) if truncated && err.error_len().is_none() => {
            std::str::from_utf8(&bytes[..err.valid_up_to()])
                .ok()
                .map(|s| s.to_string())
        }
        Err(_) => None,
    }
}

/// Standard RFC 4648 base64 encoder (avoids adding an extra crate dependency).
fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

pub(crate) fn read_single_attachment(path: &Path, allow_path_only: bool) -> ReadAttachmentOutcome {
    let path_str = path.to_string_lossy().into_owned();
    let name = display_name(path);

    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(_) => {
            return ReadAttachmentOutcome::Rejected {
                path: path_str,
                name,
                reason: "not_found".to_string(),
            };
        }
    };

    if meta.is_dir() {
        return if allow_path_only {
            ReadAttachmentOutcome::File {
                path: path_str,
                name,
                mime_type: "inode/directory".to_string(),
                size: 0,
                is_directory: true,
                text: None,
                truncated: false,
            }
        } else {
            ReadAttachmentOutcome::Rejected {
                path: path_str,
                name,
                reason: "directory_unsupported".to_string(),
            }
        };
    }

    if !meta.is_file() {
        return ReadAttachmentOutcome::Rejected {
            path: path_str,
            name,
            reason: "unsupported".to_string(),
        };
    }

    let size = meta.len();
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(_) => {
            return ReadAttachmentOutcome::Rejected {
                path: path_str,
                name,
                reason: "read_error".to_string(),
            };
        }
    };

    // Read up to MAX_TEXT_BYTES + 1 once: covers magic-byte image sniffing and
    // bounded UTF-8 text reads without ever reading gigantic files into memory.
    let mut sample = Vec::new();
    if file
        .by_ref()
        .take((MAX_TEXT_BYTES + 1) as u64)
        .read_to_end(&mut sample)
        .is_err()
    {
        return ReadAttachmentOutcome::Rejected {
            path: path_str,
            name,
            reason: "read_error".to_string(),
        };
    }

    if let Some(image_mime) = detect_image_mime(&sample, path) {
        if size > MAX_IMAGE_SOURCE_BYTES {
            return ReadAttachmentOutcome::Rejected {
                path: path_str,
                name,
                reason: "too_large".to_string(),
            };
        }
        // Finish reading the rest of the image if it exceeded MAX_TEXT_BYTES.
        let mut bytes = sample;
        if bytes.len() > MAX_TEXT_BYTES {
            let remaining_limit = MAX_IMAGE_SOURCE_BYTES.saturating_sub(bytes.len() as u64) + 1;
            if file.take(remaining_limit).read_to_end(&mut bytes).is_err() {
                return ReadAttachmentOutcome::Rejected {
                    path: path_str,
                    name,
                    reason: "read_error".to_string(),
                };
            }
            if bytes.len() as u64 > MAX_IMAGE_SOURCE_BYTES {
                return ReadAttachmentOutcome::Rejected {
                    path: path_str,
                    name,
                    reason: "too_large".to_string(),
                };
            }
        }
        return ReadAttachmentOutcome::Image {
            path: path_str,
            name,
            mime_type: image_mime.to_string(),
            size: bytes.len() as u64,
            data: encode_base64(&bytes),
        };
    }

    let truncated = sample.len() > MAX_TEXT_BYTES;
    let slice = if truncated {
        &sample[..MAX_TEXT_BYTES]
    } else {
        &sample[..]
    };

    if let Some(text) = decode_utf8_text(slice, truncated) {
        let guessed = guess_mime_type(path);
        let mime_type = if guessed == "application/octet-stream" {
            "text/plain"
        } else {
            guessed
        };
        return ReadAttachmentOutcome::File {
            path: path_str,
            name,
            mime_type: mime_type.to_string(),
            size,
            is_directory: false,
            text: Some(text),
            truncated,
        };
    }

    if allow_path_only {
        return ReadAttachmentOutcome::File {
            path: path_str,
            name,
            mime_type: guess_mime_type(path).to_string(),
            size,
            is_directory: false,
            text: None,
            truncated: false,
        };
    }

    ReadAttachmentOutcome::Rejected {
        path: path_str,
        name,
        reason: "unsupported".to_string(),
    }
}

/// Read attachments for paths that were previously authorized via OS drag-drop
/// or the native file picker.
#[tauri::command]
pub async fn read_attachment_paths(
    state: State<'_, AttachmentState>,
    paths: Vec<String>,
    allow_path_only: bool,
) -> Result<Vec<ReadAttachmentOutcome>, String> {
    let mut results = Vec::with_capacity(paths.len());
    for raw in paths {
        let path = PathBuf::from(&raw);
        if !state.is_allowed(&path) {
            results.push(ReadAttachmentOutcome::Rejected {
                name: display_name(&path),
                path: raw,
                reason: "unauthorized".to_string(),
            });
            continue;
        }
        let outcome = tokio::task::spawn_blocking(move || {
            read_single_attachment(&path, allow_path_only)
        })
        .await
        .map_err(|e| e.to_string())?;
        results.push(outcome);
    }
    Ok(results)
}

/// Native multi-file picker for the chat composer's attach button.
/// Uses the modal dialog guard so an unpinned popover stays open on macOS.
#[tauri::command]
pub async fn pick_attachments(
    app: AppHandle,
    state: State<'_, AttachmentState>,
    allow_directories: bool,
) -> Result<Vec<String>, String> {
    let _guard = crate::begin_modal_dialog(&app);

    #[cfg(target_os = "macos")]
    let picked: Vec<String> = {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            use objc2::MainThreadMarker;
            use objc2_app_kit::{NSApplication, NSModalResponseOK, NSOpenPanel};

            let paths = MainThreadMarker::new()
                .map(|mtm| {
                    let ns_app = NSApplication::sharedApplication(mtm);
                    #[allow(deprecated)]
                    ns_app.activateIgnoringOtherApps(true);
                    let panel = NSOpenPanel::openPanel(mtm);
                    panel.setCanChooseFiles(true);
                    panel.setCanChooseDirectories(allow_directories);
                    panel.setAllowsMultipleSelection(true);
                    if panel.runModal() == NSModalResponseOK {
                        panel
                            .URLs()
                            .iter()
                            .filter_map(|url| url.path().map(|p| p.to_string()))
                            .collect()
                    } else {
                        Vec::new()
                    }
                })
                .unwrap_or_default();
            let _ = tx.send(paths);
        })
        .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())?
    };

    #[cfg(target_os = "windows")]
    let picked: Vec<String> = {
        let _ = allow_directories;
        let mut cmd = tokio::process::Command::new("powershell");
        // UTF-8 stdout so non-ASCII file names (e.g. Korean) survive the pipe.
        let script = r#"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Multiselect = $true
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  foreach ($f in $dlg.FileNames) { [Console]::Out.WriteLine($f) }
}
"#;
        cmd.args(["-NoProfile", "-STA", "-Command", script])
            .creation_flags(0x0800_0000);
        let out = cmd.output().await.map_err(|e| e.to_string())?;
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(|l| l.trim_start_matches('\u{feff}').trim())
            .filter(|l| !l.is_empty())
            .map(String::from)
            .collect()
    };

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let picked: Vec<String> = {
        let _ = allow_directories;
        Vec::new()
    };

    let path_bufs: Vec<PathBuf> = picked.iter().map(PathBuf::from).collect();
    state.allow_paths(&path_bufs);
    Ok(picked)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sayknow-attachments-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn reads_png_images_by_magic_header() {
        let dir = temp_dir("png");
        let p = dir.join("shot.png");
        let payload = b"\x89PNG\r\n\x1a\nrest";
        std::fs::write(&p, payload).unwrap();

        let res = read_single_attachment(&p, false);
        assert_eq!(
            res,
            ReadAttachmentOutcome::Image {
                path: p.to_string_lossy().into_owned(),
                name: "shot.png".to_string(),
                mime_type: "image/png".to_string(),
                size: payload.len() as u64,
                data: encode_base64(payload),
            }
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_utf8_text_and_truncates_cleanly_on_multibyte_boundary() {
        let dir = temp_dir("utf8");
        let p = dir.join("notes.md");
        let mut f = File::create(&p).unwrap();
        // Repeat 3-byte Korean char '가' past MAX_TEXT_BYTES so the cutoff splits a codepoint.
        let chunk = "가".repeat((MAX_TEXT_BYTES / 3) + 50);
        f.write_all(chunk.as_bytes()).unwrap();

        let res = read_single_attachment(&p, false);
        match res {
            ReadAttachmentOutcome::File {
                name,
                mime_type,
                text,
                truncated,
                is_directory,
                ..
            } => {
                assert_eq!(name, "notes.md");
                assert_eq!(mime_type, "text/markdown");
                assert!(!is_directory);
                assert!(truncated);
                let content = text.expect("text present");
                assert!(content.len() <= MAX_TEXT_BYTES);
                assert!(content.chars().all(|c| c == '가'));
            }
            other => panic!("expected File, got {other:?}"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_binary_and_dirs_in_standard_mode_but_allows_path_refs_in_coding_mode() {
        let dir = temp_dir("bin");
        let pdf = dir.join("doc.pdf");
        std::fs::write(&pdf, b"%PDF-1.7\x00\xff\xfe").unwrap();

        assert!(matches!(
            read_single_attachment(&pdf, false),
            ReadAttachmentOutcome::Rejected { ref reason, .. } if reason == "unsupported"
        ));
        assert!(matches!(
            read_single_attachment(&pdf, true),
            ReadAttachmentOutcome::File {
                ref mime_type,
                text: None,
                is_directory: false,
                ..
            } if mime_type == "application/pdf"
        ));

        assert!(matches!(
            read_single_attachment(&dir, false),
            ReadAttachmentOutcome::Rejected { ref reason, .. } if reason == "directory_unsupported"
        ));
        assert!(matches!(
            read_single_attachment(&dir, true),
            ReadAttachmentOutcome::File {
                ref mime_type,
                text: None,
                is_directory: true,
                ..
            } if mime_type == "inode/directory"
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn allowlist_restricts_reads_to_authorized_paths_only() {
        let dir = temp_dir("allow");
        let allowed = dir.join("ok.txt");
        let denied = dir.join("secret.txt");
        std::fs::write(&allowed, "hi").unwrap();
        std::fs::write(&denied, "nope").unwrap();

        let state = AttachmentState::default();
        assert!(!state.is_allowed(&allowed));
        state.allow_paths(std::slice::from_ref(&allowed));
        assert!(state.is_allowed(&allowed));
        assert!(!state.is_allowed(&denied));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
