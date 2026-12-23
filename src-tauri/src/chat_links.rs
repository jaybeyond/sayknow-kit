//! Local files named in a chat answer: which ones exist, and opening one on click.
//!
//! Not on Windows, where a name in chat text can reach a server or a device in more ways
//! (streams, `NUL.txt`, junctions, drive-relative names) than are checked here.

use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

const MAX_PATHS: usize = 256;
const MAX_PATH_LEN: usize = 1024;

/// Kinds the system runs, installs or hands to another app's setup when "opened".
/// A click on one reveals it in its folder instead, so chat text cannot launch it.
const LAUNCHABLE_EXTENSIONS: &[&str] = &[
    "app", "command", "tool", "terminal", "sh", "bash", "zsh", "csh", "ksh", "fish", "pkg", "mpkg",
    "dmg", "jar", "workflow", "action", "scpt", "scptd", "applescript", "webloc", "inetloc",
    "fileloc", "url", "mobileconfig", "prefpane", "saver", "kext", "plugin", "bundle", "osax",
];

/// `//server/share` and `\\server\share` names: chat text must not be able to make this
/// app touch another machine.
fn is_network_or_device(raw: &str) -> bool {
    let mut chars = raw.chars();
    let mut slash = || matches!(chars.next(), Some('/' | '\\'));
    slash() && slash()
}

/// `path` without a trailing slash, which would make reading a link follow it instead.
fn normalized(path: &Path) -> PathBuf {
    path.components().collect()
}

/// Whether following the links in `path` ends up at such a name. Read link by link
/// from the root down, because resolving the path would already reach the server.
fn links_to_network_or_device(path: &Path) -> bool {
    let mut path = normalized(path);
    for _ in 0..40 {
        let parts: Vec<&Path> = path.ancestors().collect();
        let Some((link, target)) = parts
            .into_iter()
            .rev()
            .find_map(|part| std::fs::read_link(part).ok().map(|target| (part, target)))
        else {
            return false;
        };
        if is_network_or_device(&target.to_string_lossy()) {
            return true;
        }
        let mut next = link.parent().unwrap_or(link).join(&target);
        if let Some(rest) = path.strip_prefix(link).ok().filter(|rest| !rest.as_os_str().is_empty()) {
            next.push(rest);
        }
        path = normalized(&next);
    }
    true
}

/// `src/a.ts:12:3`, `src/a.ts#L12-L20` -> `src/a.ts`: an answer cites lines, the file is what opens.
fn strip_line_suffix(raw: &str) -> &str {
    let lines = |s: &str, also: &[char]| {
        s.contains(|c: char| c.is_ascii_digit()) && s.chars().all(|c| c.is_ascii_digit() || also.contains(&c))
    };
    let mut s = raw;
    if let Some(i) = s.rfind("#L").filter(|i| lines(&s[i + 2..], &['-', 'L'])) {
        s = &s[..i];
    }
    for _ in 0..2 {
        match s.rfind(':') {
            Some(i) if i > 0 && lines(&s[i + 1..], &['-']) => s = &s[..i],
            _ => break,
        }
    }
    s
}

/// Where `raw` points, before checking that anything is there. Relative paths need an
/// absolute `cwd`; without one they are not files this app can name.
fn candidate(raw: &str, cwd: Option<&Path>, home: Option<&Path>) -> Option<PathBuf> {
    let raw = raw.trim();
    if cfg!(windows) || raw.len() > MAX_PATH_LEN || raw.contains(['\0', '\n', '\r'])
        || is_network_or_device(raw)
    {
        return None;
    }
    let raw = strip_line_suffix(raw);
    if raw.is_empty() {
        return None;
    }
    let path = if raw == "~" {
        home?.to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        // `~//etc` would replace the home folder instead of continuing it.
        home?.join(rest.trim_start_matches('/'))
    } else if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        let cwd = cwd.filter(|c| c.is_absolute())?;
        cwd.join(raw)
    };
    // The folder can name a server just as well.
    (!is_network_or_device(&path.to_string_lossy())).then_some(path)
}

/// For each raw path, the absolute path when something exists there, else `None`.
// Off the main thread: a sleeping disk or a dead mount can hold `exists` for seconds.
#[tauri::command(async)]
pub fn chat_paths_resolve(paths: Vec<String>, cwd: Option<String>) -> Vec<Option<String>> {
    let cwd = cwd.map(PathBuf::from);
    let home = crate::skc::user_home();
    paths
        .iter()
        .take(MAX_PATHS)
        .map(|raw| {
            candidate(raw, cwd.as_deref(), home.as_deref())
                .filter(|p| !links_to_network_or_device(p) && p.exists())
                .map(|p| p.to_string_lossy().into_owned())
        })
        .collect()
}

fn reveals_instead(path: &Path, is_dir: bool, executable: bool) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase);
    if is_dir {
        // A folder opens in Finder; a bundle (`X.app`, `X.workflow`) is a folder macOS would run.
        return ext.is_some();
    }
    executable
        || ext.is_some_and(|e| {
            LAUNCHABLE_EXTENSIONS.contains(&e.as_str())
        })
}

/// Whether a click on `path` may only show it in its folder. Fails for a path that
/// is not on this machine, before anything looks at it.
fn must_reveal(path: &Path) -> Result<bool, String> {
    if cfg!(windows)
        || !path.is_absolute()
        || is_network_or_device(&path.to_string_lossy())
        || links_to_network_or_device(path)
    {
        return Err("path must be absolute and local".into());
    }
    // What opens is the link's target, so `notes.txt -> X.app` is judged as `X.app`.
    let target = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    let meta = std::fs::metadata(&target).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let executable = {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let executable = false;
    Ok([path, &target].iter().any(|p| reveals_instead(p, meta.is_dir(), executable)))
}

/// Opens a chat-named file with its default app, a folder in Finder, and only
/// reveals anything the system would run.
#[tauri::command(async)]
pub fn chat_path_open(app: AppHandle, path: String) -> Result<(), String> {
    let reveal = must_reveal(Path::new(&path))?;
    let opener = app.opener();
    if reveal {
        opener.reveal_item_in_dir(&path).map_err(|e| e.to_string())
    } else {
        opener.open_path(path, None::<&str>).map_err(|e| e.to_string())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn strips_cited_lines() {
        assert_eq!(strip_line_suffix("src/a.ts:12"), "src/a.ts");
        assert_eq!(strip_line_suffix("src/a.ts:12:3"), "src/a.ts");
        assert_eq!(strip_line_suffix("src/a.ts:12-20"), "src/a.ts");
        assert_eq!(strip_line_suffix("src/a.ts#L12-L20"), "src/a.ts");
        assert_eq!(strip_line_suffix("src/a.ts"), "src/a.ts");
        for name in ["src/a.ts#L", "src/a.ts#L-", "src/a.ts:-", "src/a.ts:"] {
            assert_eq!(strip_line_suffix(name), name);
        }
        assert_eq!(strip_line_suffix("C:"), "C:");
        assert_eq!(strip_line_suffix("a:b"), "a:b");
    }

    #[test]
    fn resolves_against_cwd_and_home() {
        let (cwd, home) = (Path::new("/w"), Path::new("/h"));
        let both = |raw: &str| candidate(raw, Some(cwd), Some(home));
        assert_eq!(both("src/a.ts:4"), Some("/w/src/a.ts".into()));
        assert_eq!(both("~/x"), Some("/h/x".into()));
        assert_eq!(candidate("/abs", None, None), Some("/abs".into()));
        assert_eq!(both("#L12"), None);
        assert_eq!(candidate("rel", None, Some(home)), None);
        assert_eq!(candidate("rel", Some(Path::new("relcwd")), Some(home)), None);
        assert_eq!(both("a\nb"), None);
        for remote in [r"\\host\share\a.txt", "//host/share", r"\/host\share", r"\\?\C:\a"] {
            assert_eq!(both(remote), None);
        }
        assert_eq!(candidate("a.txt", Some(Path::new("//host/share")), Some(home)), None);
        assert_eq!(both("~//etc/hosts"), Some("/h/etc/hosts".into()));
        assert_eq!(both("~///host/share"), Some("/h/host/share".into()));
    }

    #[test]
    fn judges_a_link_by_what_it_opens() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = std::env::temp_dir().join(format!("chat-open-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("X.app")).unwrap();
        for file in ["notes.txt", "run.sh", "tool"] {
            std::fs::write(dir.join(file), "x").unwrap();
        }
        std::fs::set_permissions(dir.join("tool"), std::fs::Permissions::from_mode(0o755)).unwrap();
        for (link, target) in [
            ("app.txt", "X.app"),
            ("script.txt", "run.sh"),
            ("tool.txt", "tool"),
            ("run.command", "notes.txt"),
            ("plain.txt", "notes.txt"),
            ("remote.txt", "//host/share/a.txt"),
            ("remote", "//host/share"),
            ("chain.txt", "remote.txt"),
            ("alias", "remote/"),
            ("loop", "loop"),
        ] {
            symlink(target, dir.join(link)).unwrap();
        }
        for name in ["notes.txt", "plain.txt", ""] {
            assert_eq!(must_reveal(&dir.join(name)), Ok(false), "{name}");
        }
        for name in ["app.txt", "script.txt", "tool.txt", "tool", "run.command"] {
            assert_eq!(must_reveal(&dir.join(name)), Ok(true), "{name}");
        }
        for name in ["remote.txt", "remote/a.txt", "remote/", "remote/.", "alias", "chain.txt", "loop", "loop/"] {
            assert!(must_reveal(&dir.join(name)).is_err(), "{name}");
            assert!(links_to_network_or_device(&dir.join(name)), "{name}");
        }
        assert!(must_reveal(Path::new("notes.txt")).is_err());
        assert!(must_reveal(Path::new("//host/share")).is_err());
        // Here `//tmp/x` is also a file that exists, so only the check itself can refuse it.
        let cwd = dir.to_string_lossy().into_owned();
        symlink(format!("/{cwd}/notes.txt"), dir.join("found.txt")).unwrap();
        symlink(format!("/{cwd}"), dir.join("found")).unwrap();
        for name in ["found.txt", "found/notes.txt"] {
            assert!(dir.join(name).exists() && must_reveal(&dir.join(name)).is_err(), "{name}");
        }
        let named = ["notes.txt", "found.txt", "found/notes.txt"].map(String::from).to_vec();
        assert_eq!(chat_paths_resolve(named, Some(cwd.clone())), [Some(format!("{cwd}/notes.txt")), None, None]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reports_only_existing_paths() {
        let dir = std::env::temp_dir().join(format!("chat-links-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("here.txt"), "x").unwrap();
        let out = chat_paths_resolve(
            vec!["here.txt:3".into(), "missing.txt".into()],
            Some(dir.to_string_lossy().into_owned()),
        );
        assert_eq!(out, vec![Some(dir.join("here.txt").to_string_lossy().into_owned()), None]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reveals_what_the_system_would_run() {
        assert!(reveals_instead(Path::new("/A.app"), true, false));
        assert!(!reveals_instead(Path::new("/src"), true, false));
        assert!(reveals_instead(Path::new("/run.command"), false, false));
        assert!(reveals_instead(Path::new("/x.SH"), false, false));
        assert!(reveals_instead(Path::new("/bin-tool"), false, true));
        assert!(!reveals_instead(Path::new("/notes.md"), false, false));
    }
}

#[cfg(all(test, windows))]
#[test]
fn names_no_files_on_windows() {
    let file = std::env::current_exe().unwrap().to_string_lossy().into_owned();
    assert_eq!(chat_paths_resolve(vec![file.clone()], None), [None]);
    assert!(must_reveal(Path::new(&file)).is_err());
}
