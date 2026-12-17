//! Chat view sync: read a claude conversation file (`~/.claude/projects/*/<id>.jsonl`)
//! as chat entries, so turns typed in the terminal's claude also appear in the chat.
//!
//! Called only when the chat becomes visible, after a chat turn, and when a pane's
//! output goes idle: no polling. `known_size` lets the caller skip unchanged files.
//! The file format is claude's private implementation: lines that do not match are skipped.

use serde::Serialize;
use std::io::{BufRead, BufReader};

use super::prompts::{claude_file, claude_prompt};
use super::{home_dir, valid_session_id};

const MAX_ENTRIES: usize = 400;
const MAX_TEXT_CHARS: usize = 8000;

#[derive(Serialize, Debug, Clone, PartialEq)]
pub(crate) struct TranscriptEntry {
    role: &'static str,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Transcript {
    found: bool,
    unchanged: bool,
    size: u64,
    entries: Vec<TranscriptEntry>,
}

fn clip(s: &str) -> String {
    if s.chars().count() <= MAX_TEXT_CHARS {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(MAX_TEXT_CHARS).collect::<String>())
    }
}

fn tool_summary(input: &serde_json::Value) -> String {
    for key in ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt"] {
        if let Some(s) = input.get(key).and_then(|v| v.as_str()) {
            let one: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
            return one.chars().take(200).collect();
        }
    }
    String::new()
}

pub(crate) fn entries_from_line(value: &serde_json::Value) -> Vec<TranscriptEntry> {
    if value.get("isSidechain").and_then(|v| v.as_bool()) == Some(true) {
        return vec![];
    }
    match value.get("type").and_then(|t| t.as_str()) {
        Some("user") => claude_prompt(value)
            .filter(|p| !p.command)
            .map(|p| vec![TranscriptEntry { role: "user", text: p.text, tool: None }])
            .unwrap_or_default(),
        Some("assistant") => {
            let Some(blocks) = value.pointer("/message/content").and_then(|c| c.as_array()) else {
                return vec![];
            };
            blocks
                .iter()
                .filter_map(|b| match b.get("type").and_then(|t| t.as_str()) {
                    Some("text") => b
                        .get("text")
                        .and_then(|t| t.as_str())
                        .filter(|t| !t.trim().is_empty())
                        .map(|t| TranscriptEntry { role: "assistant", text: clip(t), tool: None }),
                    Some("tool_use") => Some(TranscriptEntry {
                        role: "tool",
                        text: tool_summary(b.get("input").unwrap_or(&serde_json::Value::Null)),
                        tool: Some(b.get("name").and_then(|n| n.as_str()).unwrap_or("tool").to_string()),
                    }),
                    _ => None,
                })
                .collect()
        }
        _ => vec![],
    }
}

#[tauri::command]
pub(crate) async fn chat_transcript(session_id: String, known_size: Option<u64>) -> Result<Transcript, String> {
    tokio::task::spawn_blocking(move || {
        let empty = |found, unchanged, size| Transcript { found, unchanged, size, entries: vec![] };
        if !valid_session_id(&session_id) {
            return empty(false, false, 0);
        }
        let Some(home) = home_dir() else { return empty(false, false, 0) };
        let Some(path) = claude_file(&home.join(".claude").join("projects"), &session_id) else {
            return empty(false, false, 0);
        };
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if known_size == Some(size) {
            return empty(true, true, size);
        }
        let Ok(file) = std::fs::File::open(&path) else { return empty(false, false, 0) };
        let mut entries = Vec::new();
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            entries.extend(entries_from_line(&value));
        }
        if entries.len() > MAX_ENTRIES {
            entries.drain(..entries.len() - MAX_ENTRIES);
        }
        Transcript { found: true, unchanged: false, size, entries }
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_user_assistant_and_tools() {
        let user: serde_json::Value =
            serde_json::from_str(r#"{"type":"user","message":{"role":"user","content":"hello"}}"#).unwrap();
        assert_eq!(entries_from_line(&user)[0].text, "hello");
        let tool_result: serde_json::Value = serde_json::from_str(
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"x"}]}}"#,
        )
        .unwrap();
        assert!(entries_from_line(&tool_result).is_empty());
        let asst: serde_json::Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"hi"},{"type":"tool_use","name":"Bash","input":{"command":"ls  -la"}}]}}"#,
        )
        .unwrap();
        let e = entries_from_line(&asst);
        assert_eq!(e.len(), 2);
        assert_eq!(e[1].tool.as_deref(), Some("Bash"));
        assert_eq!(e[1].text, "ls -la");
    }
}
