// Microphone button: focus the target field, then start the OS voice typing
// (Rust system/dictation.rs: macOS Dictation / Windows Win+H). Recognized text
// arrives as ordinary text input, so the terminal and chat input paths are unchanged.

import { invoke } from "@tauri-apps/api/core";
import { t } from "../../i18n";

const MIC_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>';

export function micButton(className: string, focusTarget: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = `mic-button ${className}`;
  b.type = "button";
  b.title = t("mic.title");
  b.setAttribute("aria-label", t("mic.title"));
  b.innerHTML = MIC_SVG;
  // ボタンがフォーカスを奪うと、音声入力の挿入先が入力欄から外れる
  b.onmousedown = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };
  b.onclick = (e) => {
    e.stopPropagation();
    focusTarget();
    void invoke("start_dictation").catch((err) => {
      console.error("start_dictation failed:", err);
      b.title = `${t("mic.unavailable")} (${String(err)})`;
    });
  };
  return b;
}
