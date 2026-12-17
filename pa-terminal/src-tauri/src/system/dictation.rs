//! Microphone button: start the OS's own voice typing for the focused text field.
//!
//! - macOS: `startDictation:` through the responder chain (same as Edit > Start Dictation),
//!   so the recognized text arrives through WKWebView's normal text input.
//! - Windows: press Win+H, which opens Windows voice typing for the focused field.
//! - Other platforms: unsupported.
//!
//! The frontend focuses the target (chat composer or terminal) before calling this.

use tauri::AppHandle;

#[tauri::command]
pub(crate) async fn start_dictation(app: AppHandle) -> Result<(), String> {
    start(&app)
}

#[cfg(target_os = "macos")]
fn start(app: &AppHandle) -> Result<(), String> {
    app.run_on_main_thread(|| unsafe {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send, sel};
        let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        if ns_app.is_null() {
            return;
        }
        let nil: *mut AnyObject = std::ptr::null_mut();
        let _: bool = msg_send![ns_app, sendAction: sel!(startDictation:), to: nil, from: nil];
    })
    .map_err(|e| e.to_string())
}

#[cfg(windows)]
fn start(_app: &AppHandle) -> Result<(), String> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
        VIRTUAL_KEY, VK_H, VK_LWIN,
    };
    let key = |vk: VIRTUAL_KEY, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let inputs = [key(VK_LWIN, false), key(VK_H, false), key(VK_H, true), key(VK_LWIN, true)];
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize == inputs.len() {
        Ok(())
    } else {
        Err("failed to start Windows voice typing".into())
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn start(_app: &AppHandle) -> Result<(), String> {
    Err("voice input is not supported on this platform".into())
}
