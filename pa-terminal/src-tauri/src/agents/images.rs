//! Clipboard images have no file path. Keep them in the app cache, outside
//! the worktree, so the CLI can read them without sending binary data through the PTY.
use std::io::Write;
use std::path::Path;

use tauri::ipc::{InvokeBody, Request};
use tauri::Manager;

const MAX_BYTES: usize = 20 * 1024 * 1024;

fn cache_image(directory: &Path, bytes: &[u8]) -> Result<String, String> {
    let extension = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        ".png"
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        ".jpg"
    } else if bytes.starts_with(b"GIF89a") || bytes.starts_with(b"GIF87a") {
        ".gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        ".webp"
    } else {
        return Err("expected a PNG, JPEG, GIF or WebP image".into());
    };
    std::fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let mut file = tempfile::Builder::new()
        .prefix("paste-")
        .suffix(extension)
        .tempfile_in(directory)
        .map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    let (_, path) = file.keep().map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) async fn chat_store_image(app: tauri::AppHandle, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else { return Err("expected image bytes".into()) };
    if bytes.len() > MAX_BYTES {
        return Err("image is larger than 20 MB".into());
    }
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("chat-images");
    let bytes = bytes.clone();
    tokio::task::spawn_blocking(move || cache_image(&dir, &bytes)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clipboard_files_are_unique_and_have_the_detected_extension() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = b"\x89PNG\r\n\x1a\ntest";
        let first = cache_image(dir.path(), bytes).unwrap();
        let second = cache_image(dir.path(), bytes).unwrap();
        assert_ne!(first, second);
        assert!(first.ends_with(".png"));
        assert_eq!(std::fs::read(first).unwrap(), bytes);
        assert!(cache_image(dir.path(), b"<svg></svg>").is_err());
    }
}
