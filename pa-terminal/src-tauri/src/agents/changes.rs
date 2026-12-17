//! Pane "diff" view: what the AI changed in the pane's folder.
//!
//! - Inside a git repository the answer is the working-tree diff against HEAD
//!   (`git_worktree_diff`, untracked files included).
//! - Outside git there is no history, so the pane records a baseline when an agent
//!   starts (TUI detection or a chat turn): the text of every small file under the
//!   folder, plus size/mtime for binaries. The diff is then computed against that
//!   baseline. Baselines live in memory only, keyed by pane id.
//!
//! Both paths return one unified patch in git's format, so the frontend parses one
//! shape. Binary files appear as `Binary files a/x and b/x differ` and are only
//! offered for opening.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::Serialize;
use similar::TextDiff;
use tauri::State;

use crate::git::diff::git_worktree_diff;
use crate::git::status::git_changes;

const MAX_FILES: usize = 4000;
const MAX_DEPTH: usize = 8;
const MAX_TEXT_BYTES: u64 = 1_048_576;
const MAX_TOTAL_TEXT: usize = 64 * 1_048_576;
const MAX_PATCH_BYTES: usize = 2 * 1_048_576;
const SKIP_DIRS: [&str; 10] = [
    "node_modules", "target", "dist", "build", "__pycache__", "venv", ".venv", "Library", "Pods", "DerivedData",
];

enum Entry {
    Text(String),
    Binary { len: u64, mtime: Option<SystemTime> },
}

struct Snapshot {
    root: PathBuf,
    files: BTreeMap<String, Entry>,
    truncated: bool,
}

#[derive(Default)]
pub(crate) struct ChangeBaselines(Mutex<HashMap<String, Snapshot>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChangeDiff {
    /// "git" | "snapshot" | "none"
    mode: &'static str,
    /// Absolute folder the patch paths are relative to
    root: Option<String>,
    patch: String,
    truncated: bool,
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|b| *b == 0) || std::str::from_utf8(bytes).is_err()
}

fn take_snapshot(root: &Path) -> Snapshot {
    let mut files = BTreeMap::new();
    let mut truncated = false;
    let mut total = 0usize;
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                if depth + 1 >= MAX_DEPTH {
                    truncated = true;
                    continue;
                }
                stack.push((path, depth + 1));
                continue;
            }
            if !ft.is_file() || name == ".DS_Store" {
                continue;
            }
            if files.len() >= MAX_FILES {
                truncated = true;
                break;
            }
            let Ok(rel) = path.strip_prefix(root) else { continue };
            let rel = rel.to_string_lossy().replace('\\', "/");
            let Ok(meta) = entry.metadata() else { continue };
            let binary_entry = || Entry::Binary { len: meta.len(), mtime: meta.modified().ok() };
            if meta.len() > MAX_TEXT_BYTES || total >= MAX_TOTAL_TEXT {
                files.insert(rel, binary_entry());
                continue;
            }
            match fs::read(&path) {
                Ok(bytes) if !is_binary(&bytes) => {
                    total += bytes.len();
                    files.insert(rel, Entry::Text(String::from_utf8(bytes).unwrap_or_default()));
                }
                Ok(_) => {
                    files.insert(rel, binary_entry());
                }
                Err(_) => {}
            }
        }
    }
    Snapshot { root: root.to_path_buf(), files, truncated }
}

fn text_patch(path: &str, old: Option<&str>, new: Option<&str>) -> String {
    let (a, b) = (old.unwrap_or(""), new.unwrap_or(""));
    let mut out = format!("diff --git a/{path} b/{path}\n");
    if old.is_none() {
        out.push_str("new file mode 100644\n");
    } else if new.is_none() {
        out.push_str("deleted file mode 100644\n");
    }
    let from = if old.is_some() { format!("a/{path}") } else { "/dev/null".into() };
    let to = if new.is_some() { format!("b/{path}") } else { "/dev/null".into() };
    let diff = TextDiff::from_lines(a, b);
    out.push_str(&diff.unified_diff().context_radius(3).header(&from, &to).to_string());
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

fn binary_patch(path: &str, added: bool, deleted: bool) -> String {
    let from = if added { "/dev/null".to_string() } else { format!("a/{path}") };
    let to = if deleted { "/dev/null".to_string() } else { format!("b/{path}") };
    format!("diff --git a/{path} b/{path}\nBinary files {from} and {to} differ\n")
}

/// Compare a baseline with the current folder contents as one git-style patch.
fn snapshot_patch(base: &Snapshot) -> (String, bool) {
    let now = take_snapshot(&base.root);
    let mut out = String::new();
    let mut truncated = base.truncated || now.truncated;
    let mut paths: Vec<&String> = base.files.keys().chain(now.files.keys()).collect();
    paths.sort();
    paths.dedup();
    for path in paths {
        if out.len() >= MAX_PATCH_BYTES {
            truncated = true;
            break;
        }
        let piece = match (base.files.get(path), now.files.get(path)) {
            (Some(Entry::Text(a)), Some(Entry::Text(b))) if a == b => continue,
            (Some(Entry::Text(a)), Some(Entry::Text(b))) => text_patch(path, Some(a), Some(b)),
            (None, Some(Entry::Text(b))) => text_patch(path, None, Some(b)),
            (Some(Entry::Text(a)), None) => text_patch(path, Some(a), None),
            (
                Some(Entry::Binary { len: l1, mtime: m1 }),
                Some(Entry::Binary { len: l2, mtime: m2 }),
            ) if l1 == l2 && m1 == m2 => continue,
            (None, Some(_)) => binary_patch(path, true, false),
            (Some(_), None) => binary_patch(path, false, true),
            (Some(_), Some(_)) => binary_patch(path, false, false),
            (None, None) => continue,
        };
        out.push_str(&piece);
    }
    (out, truncated)
}

async fn git_root(cwd: &str) -> Option<String> {
    let changes = git_changes(cwd.to_string()).await.ok()?;
    if changes.repo { changes.root } else { None }
}

/// Record the folder's current contents as this pane's baseline, unless the folder is
/// in git (git already knows) or a baseline exists and `force` is false.
#[tauri::command]
pub(crate) async fn change_baseline(
    baselines: State<'_, ChangeBaselines>,
    key: String,
    cwd: String,
    force: bool,
) -> Result<(), String> {
    if cwd.is_empty() || git_root(&cwd).await.is_some() {
        return Ok(());
    }
    if !force && baselines.0.lock().map_err(|_| "poisoned")?.contains_key(&key) {
        return Ok(());
    }
    let root = PathBuf::from(&cwd);
    // Refuse whole home directories or filesystem roots: too big to mean "the project".
    let home = crate::env::home_dir();
    if root.parent().is_none() || home.as_deref() == Some(root.as_path()) {
        return Ok(());
    }
    let snap = tokio::task::spawn_blocking(move || take_snapshot(&root))
        .await
        .map_err(|e| e.to_string())?;
    baselines.0.lock().map_err(|_| "poisoned")?.insert(key, snap);
    Ok(())
}

#[tauri::command]
pub(crate) async fn change_diff(
    baselines: State<'_, ChangeBaselines>,
    key: String,
    cwd: String,
) -> Result<ChangeDiff, String> {
    if !cwd.is_empty() {
        if let Some(root) = git_root(&cwd).await {
            let d = git_worktree_diff(cwd).await?;
            return Ok(ChangeDiff { mode: "git", root: Some(root), patch: d.patch, truncated: d.truncated });
        }
    }
    // Move the snapshot out while diffing so the lock is not held across the walk.
    let snap = baselines.0.lock().map_err(|_| "poisoned")?.remove(&key);
    let Some(snap) = snap else {
        return Ok(ChangeDiff { mode: "none", root: None, patch: String::new(), truncated: false });
    };
    let (snap, patch, truncated) = tokio::task::spawn_blocking(move || {
        let (patch, truncated) = snapshot_patch(&snap);
        (snap, patch, truncated)
    })
    .await
    .map_err(|e| e.to_string())?;
    let root = snap.root.to_string_lossy().into_owned();
    baselines.0.lock().map_err(|_| "poisoned")?.entry(key).or_insert(snap);
    Ok(ChangeDiff { mode: "snapshot", root: Some(root), patch, truncated })
}

#[tauri::command]
pub(crate) async fn change_forget(baselines: State<'_, ChangeBaselines>, key: String) -> Result<(), String> {
    baselines.0.lock().map_err(|_| "poisoned")?.remove(&key);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_reports_text_and_binary_changes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
        fs::write(root.join("same.txt"), "same\n").unwrap();
        fs::write(root.join("gone.txt"), "bye\n").unwrap();
        fs::write(root.join("book.xlsx"), [0u8, 1, 2, 3]).unwrap();
        fs::create_dir(root.join("node_modules")).unwrap();
        fs::write(root.join("node_modules/x.js"), "x").unwrap();
        let base = take_snapshot(root);
        assert!(!base.files.contains_key("node_modules/x.js"));

        fs::write(root.join("a.txt"), "one\nTWO\n").unwrap();
        fs::remove_file(root.join("gone.txt")).unwrap();
        fs::write(root.join("new.txt"), "hi\n").unwrap();
        fs::write(root.join("book.xlsx"), [0u8, 1, 2, 3, 4]).unwrap();
        let (patch, _) = snapshot_patch(&base);

        assert!(patch.contains("diff --git a/a.txt b/a.txt"), "{patch}");
        assert!(patch.contains("-two\n+TWO\n"), "{patch}");
        assert!(patch.contains("+++ /dev/null"), "{patch}");
        assert!(patch.contains("--- /dev/null\n+++ b/new.txt"), "{patch}");
        assert!(patch.contains("Binary files a/book.xlsx and b/book.xlsx differ"), "{patch}");
        assert!(!patch.contains("same.txt"), "{patch}");
    }
}
