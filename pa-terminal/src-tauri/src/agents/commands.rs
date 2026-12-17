//! Chat view slash-command suggestions: list claude's custom commands and skills
//! (`~/.claude/commands`, `<cwd>/.claude/commands`, and the matching `skills` folders),
//! so they can be told apart from built-in commands in the chat input.
//!
//! Read only when the chat input starts with `/`. Subfolders of `commands` become
//! `ns:name`, as claude names them. Only names are listed: descriptions are written in
//! the author's language and cannot follow the app's display language.

use serde::Serialize;
use std::path::{Path, PathBuf};

use super::home_dir;

const MAX_COMMANDS: usize = 300;
const MAX_DEPTH: usize = 3;

#[derive(Serialize, Debug, Clone, PartialEq)]
pub(crate) struct SlashCommand {
    name: String,
    /// "user" (~/.claude) or "project" (<cwd>/.claude)
    scope: &'static str,
    /// "command" or "skill"
    kind: &'static str,
}

fn walk_commands(dir: &Path, prefix: &str, depth: usize, scope: &'static str, out: &mut Vec<SlashCommand>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if out.len() >= MAX_COMMANDS {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            if depth < MAX_DEPTH {
                walk_commands(&path, &format!("{prefix}{name}:"), depth + 1, scope, out);
            }
        } else if let Some(stem) = name.strip_suffix(".md") {
            out.push(SlashCommand {
                name: format!("{prefix}{stem}"),
                scope,
                kind: "command",
            });
        }
    }
}

fn skills(dir: &Path, scope: &'static str, out: &mut Vec<SlashCommand>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if out.len() >= MAX_COMMANDS {
            return;
        }
        let file = entry.path().join("SKILL.md");
        if file.is_file() {
            out.push(SlashCommand {
                name: entry.file_name().to_string_lossy().into_owned(),
                scope,
                kind: "skill",
            });
        }
    }
}

pub(crate) fn list(home: Option<&Path>, cwd: Option<&Path>) -> Vec<SlashCommand> {
    let mut out = Vec::new();
    let roots: Vec<(PathBuf, &'static str)> = cwd
        .map(|c| (c.join(".claude"), "project"))
        .into_iter()
        .chain(home.map(|h| (h.join(".claude"), "user")))
        .collect();
    for (root, scope) in &roots {
        walk_commands(&root.join("commands"), "", 0, scope, &mut out);
        skills(&root.join("skills"), scope, &mut out);
    }
    // 同名はプロジェクト側を優先
    let mut seen = std::collections::HashSet::new();
    out.retain(|c| seen.insert(c.name.clone()));
    out
}

#[tauri::command]
pub(crate) async fn chat_slash_commands(cwd: Option<String>) -> Result<Vec<SlashCommand>, String> {
    tokio::task::spawn_blocking(move || {
        let home = home_dir();
        let cwd = cwd.filter(|c| !c.is_empty()).map(PathBuf::from);
        // ホームで開いたペインでは同じフォルダーを二重に読まない
        let cwd = cwd.filter(|c| Some(c) != home.as_ref());
        list(home.as_deref(), cwd.as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_commands_skills_and_prefers_project() {
        let root = std::env::temp_dir().join(format!("pa-cmds-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let home = root.join("home");
        let proj = root.join("proj");
        std::fs::create_dir_all(home.join(".claude/commands/git")).unwrap();
        std::fs::create_dir_all(home.join(".claude/skills/pdf")).unwrap();
        std::fs::create_dir_all(proj.join(".claude/commands")).unwrap();
        std::fs::write(home.join(".claude/commands/git/pr.md"), "---\ndescription: \"Open a PR\"\n---\nbody").unwrap();
        std::fs::write(home.join(".claude/commands/deploy.md"), "# Deploy home").unwrap();
        std::fs::write(home.join(".claude/skills/pdf/SKILL.md"), "---\nname: pdf\ndescription: PDFs\n---").unwrap();
        std::fs::write(proj.join(".claude/commands/deploy.md"), "Deploy project").unwrap();
        let got = list(Some(&home), Some(&proj));
        let names: Vec<_> = got.iter().map(|c| (c.name.as_str(), c.scope, c.kind)).collect();
        assert_eq!(
            names,
            vec![("deploy", "project", "command"), ("git:pr", "user", "command"), ("pdf", "user", "skill")]
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
