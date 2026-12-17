//! Chat view sync: read a claude conversation file (`~/.claude/projects/*/<id>.jsonl`)
//! as chat entries, so turns typed in the terminal's claude also appear in the chat.
//!
//! Visible, busy panes refresh regularly. `known_size` skips unchanged files and
//! only the latest messages are read and sent across IPC.
//! The file format is claude's private implementation: lines that do not match are skipped.

use serde::Serialize;
use std::io::{Read, Seek, SeekFrom};

use super::prompts::{claude_file, claude_prompt};
use super::{home_dir, valid_session_id};

const MAX_ENTRIES: usize = 400;
const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;
const MAX_CONTENT_BYTES: usize = 256 * 1024;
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
            return s
                .split_whitespace()
                .flat_map(|word| word.chars().chain(std::iter::once(' ')))
                .take(200)
                .collect::<String>()
                .trim_end()
                .to_string();
        }
    }
    String::new()
}

pub(crate) fn entries_from_line(value: &serde_json::Value) -> Vec<TranscriptEntry> {
    if value.get("isSidechain").and_then(|v| v.as_bool()) == Some(true) {
        return vec![];
    }
    match value.get("type").and_then(|t| t.as_str()) {
        // スラッシュコマンド（カスタムコマンド含む）は "command" として出す。`! cmd` は出さない。
        Some("user") => claude_prompt(value)
            .filter(|p| !p.command || p.text.starts_with('/'))
            .map(|p| {
                let role = if p.command { "command" } else { "user" };
                vec![TranscriptEntry { role, text: p.text, tool: None }]
            })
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
                        tool: Some(
                            b.get("name")
                                .and_then(|n| n.as_str())
                                .unwrap_or("tool")
                                .chars()
                                .take(200)
                                .collect(),
                        ),
                    }),
                    _ => None,
                })
                .collect()
        }
        _ => vec![],
    }
}

/// claude の会話を消すコマンド（/clear と別名の /reset・/new）
pub(crate) fn is_clear_command(text: &str) -> bool {
    matches!(text.split_whitespace().next(), Some("/clear" | "/reset" | "/new"))
}

fn recent_entries(mut file: impl Read + Seek, size: u64) -> std::io::Result<Vec<TranscriptEntry>> {
    let start = size.saturating_sub(MAX_READ_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(size - start).read_to_end(&mut bytes)?;

    // Read backwards so that a large tool result or a long conversation cannot
    // force parsing the entire history. A partial JSONL line is harmless.
    let mut entries = Vec::new();
    let mut remaining = MAX_CONTENT_BYTES;
    'lines: for line in bytes.rsplit(|&b| b == b'\n') {
        let Ok(value) = serde_json::from_slice(line) else { continue };
        // /clear より前は消した会話。同じファイルに残っていても表示しない。
        if claude_prompt(&value).is_some_and(|p| p.command && is_clear_command(&p.text)) {
            break;
        }
        for entry in entries_from_line(&value).into_iter().rev() {
            let len = entry.text.len() + entry.tool.as_ref().map_or(0, String::len);
            if len > remaining {
                break 'lines;
            }
            remaining -= len;
            entries.push(entry);
            if entries.len() == MAX_ENTRIES {
                break 'lines;
            }
        }
    }
    entries.reverse();
    Ok(entries)
}

#[tauri::command]
pub(crate) async fn chat_transcript(
    session_id: String,
    known_size: Option<u64>,
) -> Result<Transcript, String> {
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
        let Ok(entries) = recent_entries(file, size) else { return empty(false, false, 0) };
        Transcript { found: true, unchanged: false, size, entries }
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_latest_complete_messages_in_order_within_budget() {
        let mut log = String::new();
        for i in 0..=MAX_ENTRIES {
            log.push_str(&format!(r#"{{"type":"user","message":{{"content":"{i}"}}}}"#));
            log.push('\n');
        }
        log.push_str(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}}"#);
        log.push_str("\n{\"type\":");
        let read = |s: &str| recent_entries(std::io::Cursor::new(s), s.len() as u64).unwrap();
        let entries = read(&log);
        assert_eq!(entries.len(), MAX_ENTRIES);
        assert_eq!(entries[0].text, "3");
        assert_eq!(entries[MAX_ENTRIES - 2].text, "a");
        assert_eq!(entries[MAX_ENTRIES - 1].text, "b");
        let row = serde_json::json!({ "type": "user", "message": { "content": "あ".repeat(1000) } });
        let large = read(&format!("{row}\n").repeat(100));
        assert_eq!(large.len(), MAX_CONTENT_BYTES / 3000);
        assert_eq!(large.last().unwrap().text, "あ".repeat(1000));
    }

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

    #[test]
    fn shows_commands_and_drops_history_before_clear() {
        let log = [
            r#"{"type":"user","message":{"content":"old"}}"#,
            r#"{"type":"user","message":{"content":"<command-name>/clear</command-name>\n<command-args></command-args>"}}"#,
            r#"{"type":"user","message":{"content":"<command-name>/review</command-name>\n<command-args>main</command-args>"}}"#,
            r#"{"type":"user","message":{"content":"<bash-input>ls</bash-input>"}}"#,
            r#"{"type":"user","message":{"content":"new"}}"#,
        ]
        .join("\n");
        let entries = recent_entries(std::io::Cursor::new(&log), log.len() as u64).unwrap();
        let got: Vec<_> = entries.iter().map(|e| (e.role, e.text.as_str())).collect();
        assert_eq!(got, vec![("command", "/review main"), ("user", "new")]);
    }
}
