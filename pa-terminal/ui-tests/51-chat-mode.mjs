export default async function (ctx) {
const { browser, check, BASE_URL } = ctx;

// ============================================================
// チャットモード: TUI / チャット / 両方 の切り替え、送信と描画、TUI との会話共有、保存と復元
// ============================================================

const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message));
const TUI_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
await page.addInitScript((id) => {
  window.__mockPtyAgentAll = "claude";
  window.__mockAgentSessionId = id;
  window.__mockSlashCommands = [
    { name: "deploy", scope: "project", kind: "command" },
    { name: "pdf", scope: "user", kind: "skill" },
  ];
  window.__mockSessionLoad = JSON.stringify({
    version: 5,
    activeId: "alpha",
    workspaces: [
      { id: "alpha", name: "Alpha", shellKind: "default", broadcast: false,
        root: { kind: "leaf", title: "alpha", agent: { kind: "claude", sessionId: id } } },
    ],
  });
}, TUI_ID);
await page.goto(BASE_URL);
await page.waitForSelector(".pane-mode-switch");

const display = (sel) => page.evaluate((s) => getComputedStyle(document.querySelector(s)).display, sel);
check("starts in TUI mode", await display(".chat-view") === "none" && await display(".pane-body") !== "none");

await page.click('.pane-mode-switch button[data-mode="chat"]');
await page.waitForTimeout(200);
check("chat mode hides the terminal", await display(".pane-body") === "none" && await display(".chat-view") === "flex");
check("chat mode focuses the composer", await page.evaluate(() => document.activeElement?.classList.contains("chat-input")));

// 送信はターミナル（PTY）への入力になる。claude 実行中として検知済みなので起動はしない
await page.fill(".chat-input", "hello chat");
await page.keyboard.press("Enter");
check("user bubble shown immediately", (await page.textContent(".chat-user .chat-body")) === "hello chat");
await page.waitForFunction(() => (window.__ptyWrites ?? []).some((w) => w.data === "\r"), null, { timeout: 5000 }).catch(() => {});
const writes = await page.evaluate(() => (window.__ptyWrites ?? []).map((w) => w.data));
check("chat text is typed into the terminal", writes.some((d) => d.includes("hello chat")), JSON.stringify(writes));
check("Enter is sent after the text", writes.at(-1) === "\r", JSON.stringify(writes));
check("claude is not started again", !writes.some((d) => d === "claude\r"));

await page.fill(".chat-input", "line1");
await page.keyboard.press("Shift+Enter");
check("Shift+Enter does not send", (await page.evaluate(() => (window.__ptyWrites ?? []).filter((w) => w.data.includes("line1")).length)) === 0);
await page.fill(".chat-input", "");

await page.click('.pane-mode-switch button[data-mode="split"]');
await page.waitForTimeout(200);
check("split shows both", await display(".pane-body") !== "none" && await display(".chat-view") === "flex");

await page.waitForTimeout(1500);
const saved = await page.evaluate(() => window.__savedSession);
const leaf = saved && JSON.parse(saved).workspaces[0].root;
check("chat state is saved", leaf?.chat?.mode === "split", JSON.stringify(leaf?.chat ?? null).slice(0, 200));

await page.click('.pane-mode-switch button[data-mode="tui"]');
await page.waitForTimeout(200);
check("back to TUI hides the chat", await display(".chat-view") === "none");

// ターミナルの claude の会話をチャットへ取り込む
await page.evaluate(() => {
  window.__mockChatTranscript = { found: true, unchanged: false, size: 10, entries: [
    { role: "user", text: "typed in terminal" },
    { role: "assistant", text: "answer from terminal" },
  ] };
});
await page.click('.pane-mode-switch button[data-mode="chat"]');
await page.waitForFunction(() => document.querySelector(".chat-log")?.textContent.includes("typed in terminal"));
check("chat shows the terminal conversation", (await page.textContent(".chat-log")).includes("answer from terminal"));
check("transcript read for the TUI session", (await page.evaluate(() => window.__chatTranscriptCalls)).includes(TUI_ID));

// 貼り付け直後にエージェントが終了しても、シェルへ Enter を送らない。
await page.fill(".chat-input", "interrupted");
await page.keyboard.press("Enter");
await page.waitForFunction(() => window.__ptyWrites.some((w) => w.data.includes("interrupted")));
await page.evaluate(() => { window.__mockPtyAgentAll = null; });
await page.waitForSelector(".chat-error", { timeout: 3000 });
check("agent exit between paste and Enter cancels Enter", await page.evaluate(() =>
  window.__ptyWrites.at(-1).data.includes("interrupted")));
await page.fill(".chat-input", "stale agent");
await page.keyboard.press("Enter");
await page.waitForFunction(() => document.querySelectorAll(".chat-error").length === 2);
check("stale agent detection never sends chat text to the shell", await page.evaluate(() =>
  !window.__ptyWrites.some((w) => w.data.includes("stale agent"))));
await page.evaluate(() => {
  window.__mockPtyAgentAll = "claude";
  const id = document.querySelector(".pane").dataset.paneId;
  window.__emit("pty:act", { id, busy: false, busyMs: 2200, waiting: true });
});
check("idle updates the waiting notice immediately", await page.isVisible(".chat-status"));
await page.evaluate(() => {
  const id = document.querySelector(".pane").dataset.paneId;
  window.__emit("pty:act", { id, busy: false, busyMs: 2200, waiting: false });
});
await page.waitForTimeout(1700);
const idleCalls = await page.evaluate(() => window.__chatTranscriptCalls.length);
await page.waitForTimeout(1700);
check("unmatched prompts do not poll forever", await page.evaluate(() => window.__chatTranscriptCalls.length) === idleCalls);
check("session save retains the ID without copying transcript text", await page.evaluate((id) => {
  const chat = JSON.parse(window.__savedSession).workspaces[0].root.chat;
  return chat.sessionId === id && !("entries" in chat);
}, TUI_ID));

// マイク: チャット欄にフォーカスして OS の音声入力を開始
await page.click(".chat-mic");
check("chat mic starts dictation in the composer", await page.evaluate(() =>
  window.__dictationStarted === 1 && document.activeElement?.classList.contains("chat-input")));
await page.click('.pane-mode-switch button[data-mode="tui"]');
await page.waitForTimeout(200);
await page.click(".pane-mic");
check("terminal mic starts dictation in the terminal", await page.evaluate(() =>
  window.__dictationStarted === 2 && document.activeElement?.classList.contains("xterm-helper-textarea")));

check("terminal button is labelled Terminal", (await page.textContent('.pane-mode-switch button[data-mode="tui"]')) === "Terminal");

// diff: git 外（記録なし）→ 記録ボタン、変更あり → +/- とバイナリの「開く」
await page.click('.pane-mode-switch button[data-mode="diff"]');
await page.waitForSelector(".diff-start");
check("dictation is disabled with both inputs hidden", await page.isDisabled(".pane-mic"));
check("diff without baseline offers recording", await display(".pane-body") === "none" && await page.isVisible(".diff-start"));
await page.evaluate(() => {
  window.__mockChangeDiff = {
    mode: "snapshot",
    root: "/home/user/proj",
    truncated: false,
    patch: [
      "diff --git a/a.txt b/a.txt", "--- a/a.txt", "+++ b/a.txt", "@@ -1,2 +1,2 @@", " one", "-two", "+TWO",
      "diff --git a/book.xlsx b/book.xlsx", "Binary files a/book.xlsx and b/book.xlsx differ",
      "diff --git a/new.txt b/new.txt", "new file mode 100644", "--- /dev/null", "+++ b/new.txt", "@@ -0,0 +1 @@", "+hi", "",
    ].join("\n"),
  };
});
await page.click(".diff-pane-head button:last-child");
await page.waitForSelector(".diff-file");
check("diff lists three files", await page.locator(".diff-file").count() === 3);
check("diff shows added and removed lines", await page.locator(".diff-add").count() === 2 && await page.locator(".diff-del").count() === 1);
check("binary file shows a note, no lines", await page.locator(".diff-binary").count() === 1);
check("new file marked A", (await page.locator(".diff-status-A").count()) === 1);

// /clear 後に、既存のエージェント検知スイープが古い会話を再表示しない。
await page.evaluate(() => { window.__mockAgentSessionId = null; });
await page.click('.pane-mode-switch button[data-mode="chat"]');
await page.click(".chat-options .chat-link");
await page.waitForFunction(() => window.__ptyWrites.some((w) => w.data === "/clear\r"));
await page.evaluate(() => {
  const id = document.querySelector(".pane").dataset.paneId;
  window.__emit("pty:act", { id, busy: false, busyMs: 2200, waiting: false });
});
await page.waitForFunction(() => {
  const leaf = JSON.parse(window.__savedSession).workspaces[0].root;
  return !leaf.agent.sessionId && !leaf.chat.sessionId;
});
check("new chat clears the pinned conversation", await page.locator(".chat-user").count() === 0);

// 分割で狭くても重ならないよう、表示切り替えはブランチの行の上に置く。
check("mode switch sits on its own row above the branch row", await page.evaluate(() => {
  const modes = document.querySelector(".pane-bar-modes");
  const head = document.querySelector(".pane-bar-head");
  return !!modes?.querySelector(".pane-mode-switch") && !head.querySelector(".pane-mode-switch") &&
    modes.getBoundingClientRect().bottom <= head.getBoundingClientRect().top + 1;
}));

// カスタムコマンド（初期スクリプトで用意）は候補に「カスタム」印付きで出て、Tab で補完できる。
await page.fill(".chat-input", "/de");
await page.waitForSelector(".chat-cmd-menu:not([hidden]) .chat-cmd-item");
check("custom command suggested with a custom badge and no description", await page.evaluate(() => {
  const first = document.querySelector(".chat-cmd-item");
  return first.querySelector(".chat-cmd-name").textContent === "/deploy" &&
    first.querySelector(".chat-cmd-badge.is-custom") !== null && first.children.length === 2; // 説明文は出さない
}));
await page.press(".chat-input", "Tab");
check("Tab completes the command", await page.inputValue(".chat-input") === "/deploy " &&
  await page.locator(".chat-cmd-menu").isHidden());
await page.fill(".chat-input", "/deploy now");
await page.press(".chat-input", "Enter");
await page.waitForSelector(".chat-command .chat-cmd-badge.is-custom");
check("sent custom command shows as a command", (await page.textContent(".chat-command .chat-cmd-name")) === "/deploy now");

// チャットから /clear を送ると、表示中のメッセージも消える。
await page.waitForFunction(() => window.__ptyWrites.some((w) => w.data.includes("/deploy now")));
await page.waitForTimeout(1000);
await page.evaluate(() => { window.__ptyWrites.length = 0; });
await page.fill(".chat-input", "/clear");
await page.press(".chat-input", "Escape");
await page.press(".chat-input", "Enter");
await page.waitForFunction(() => window.__ptyWrites.some((w) => w.data === "/clear\r"));
check("/clear from the chat empties the chat", await page.locator(".chat-msg").count() === 0);
await page.close();

// 画像の貼り付け・HTML5 ドロップ・ネイティブのパスドロップは送信まで下書き。
const photos = await browser.newPage({ viewport: { width: 1280, height: 820 } });
await photos.addInitScript(() => { window.__mockPtyAgentAll = "claude"; });
await photos.goto(BASE_URL);
await photos.click('.pane-mode-switch button[data-mode="split"]');
const attach = (kind) => photos.evaluate((kind) => {
  const input = document.querySelector(".chat-input");
  const data = new DataTransfer();
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
  data.items.add(new File([bytes], "test.png", { type: "image/png" }));
  const options = { bubbles: true, cancelable: true };
  const event = kind === "paste"
    ? new ClipboardEvent("paste", { ...options, clipboardData: data })
    : new DragEvent("drop", { ...options, dataTransfer: data });
  return !input.dispatchEvent(event);
}, kind);
const previews = (n) => photos.waitForFunction((n) => {
  const images = [...document.querySelectorAll(".chat-images img")];
  return images.length === n && images.every((img) => img.naturalWidth > 0);
}, n, { timeout: 4000 });
await photos.fill(".chat-input", "見てください");
check("image paste is handled by the composer", await attach("paste"));
await previews(1);
check("an image drop previews beside the pasted image", await attach("drop"));
await previews(2);
await photos.locator(".chat-image button").last().click();
await previews(1);
check("removing an image preserves text and leaves the clipboard image unsaved",
  await photos.inputValue(".chat-input") === "見てください" && await photos.evaluate(() => !window.__storedImages));
await photos.locator(".chat-input").evaluate((input) => {
  const r = input.getBoundingClientRect();
  window.__emit("filedrop:drop", { paths: ["/tmp/画像 1.png"], x: r.left + 10, y: r.top + 10 });
});
await previews(2);
check("native image drop into split chat never writes to the terminal", await photos.evaluate(() =>
  !window.__ptyWrites.length && document.activeElement?.classList.contains("chat-input")));
await photos.keyboard.press("Enter");
// 本文の貼り付けと Enter の間に、Claude が画像と依頼文を別の行に描画する。
await photos.waitForFunction(() => window.__ptyWrites.length > 0);
await photos.evaluate(() => window.__ptyPushAll(
  '\x1b[2J\x1b[H✻ Churned for 6s · done 3:11\r\n───────────────\r\n' +
  '❯ @/mock/chat-images/paste-1.png @"/tmp/画像 1.png"\r\n  見てください\r\n───────────────\r\n  ? for shortcuts'));
await photos.waitForFunction(() => window.__ptyWrites.at(-1)?.data === "\r", null, { timeout: 4000 });
check("wrapped image prompt is submitted without a choice or a retry draft", await photos.evaluate(() =>
  !document.querySelector(".chat-choice, .chat-error") && !document.querySelector(".chat-input").value));
check("send passes both image paths and the prompt once", await photos.evaluate(() =>
  window.__storedImages === 1 && window.__ptyWrites.length === 2 &&
  window.__ptyWrites[0].data === '@/mock/chat-images/paste-1.png @"/tmp/画像 1.png" 見てください'));
check("sent images move from the composer to the user message", await photos.evaluate(() =>
  !document.querySelector(".chat-images img") && document.querySelectorAll(".chat-user img").length === 2));
await attach("paste");
await previews(1);
await photos.click(".chat-send");
await photos.waitForFunction(() => window.__ptyWrites.length >= 4, null, { timeout: 4000 });
check("an image alone can be sent while the terminal is busy", await photos.evaluate(() =>
  window.__ptyWrites[2].data === "@/mock/chat-images/paste-2.png"));
const showScreen = async (screen) => {
  await photos.evaluate(async (text) => {
    const { panes } = await import("/src/workspace/state.ts");
    const pane = panes.values().next().value;
    await new Promise((resolve) => pane.term.write("\x1b[2J\x1b[H" + text, resolve));
    pane.onTerminalActivity();
  }, screen);
  return photos.locator(".chat-choice").allTextContents();
};
check("ordinary multiline text is not a menu",
  !(await showScreen("❯ 長い文章の一行目\r\n  二行目\r\n  三行目")).length);
check("unnumbered options require a menu hint and exclude it from the buttons",
  (await showScreen("Choose a format\r\n ❯ Text\r\n   JSON\r\n   Enter to select · Esc to cancel")).join("|") === "Text|JSON");
check("numbered approvals work without a footer and with the second option selected",
  (await showScreen("Allow this edit?\r\n   1. Yes\r\n ❯ 2. No")).join("|") === "はい|いいえ");
const command = 'cat "/tmp/' + "example-".repeat(25) + 'data.txt" | sort';
const approval = await showScreen(
  "前の回答の末尾です。\r\n✻ Churned for 6s · done 3:11\r\n" +
  ` Bash command\r\n\r\n   ${command}\r\n\r\n Do you want to proceed?\r\n\r\n` +
  " ❯ 1. Yes\r\n   2. Yes, and don't ask again for this command\r\n   3. No");
check("approval keeps the entire wrapped command separate from the question and excludes earlier output",
  await photos.textContent(".chat-choice-question") === "この操作を実行しますか？" &&
  await photos.textContent(".chat-choice-detail") === command);
check("approval preserves any extra permission scope in the label",
  approval[1] === "許可して、このコマンドは今後確認しない" &&
  await photos.locator(".chat-choice").nth(1).getAttribute("title") === "Yes, and don't ask again for this command");
const unknown = "Yes, but only for the next two operations";
check("unrecognized permission conditions stay verbatim",
  (await showScreen(`Do you want to proceed?\r\n ❯ 1. ${unknown}\r\n   2. No`))[0] === unknown);
await photos.close();

// エージェント未起動のターミナル: チャット送信で claude を起動してから入力する
const page2 = await browser.newPage({ viewport: { width: 1280, height: 820 } });
await page2.goto(BASE_URL);
await page2.waitForSelector(".pane-mode-switch");
await page2.click('.pane-mode-switch button[data-mode="chat"]');
await page2.fill(".chat-input", "start please");
await page2.keyboard.press("Enter");
await page2.waitForFunction(() => (window.__ptyWrites ?? []).some((w) => w.data === "claude\r"), null, { timeout: 5000 }).catch(() => {});
check("chat starts claude when nothing runs", await page2.evaluate(() => (window.__ptyWrites ?? []).some((w) => w.data === "claude\r")));
check("prompt waits for claude to be detected", !(await page2.evaluate(() => (window.__ptyWrites ?? []).some((w) => w.data.includes("start please")))));
await page2.evaluate(() => { window.__mockPtyAgentAll = "claude"; });
await page2.waitForFunction(() => (window.__ptyWrites ?? []).some((w) => w.data.includes("start please")), null, { timeout: 15000 }).catch(() => {});
check("prompt is typed once claude runs", await page2.evaluate(() => (window.__ptyWrites ?? []).some((w) => w.data.includes("start please"))));

// 起動直後のフォルダー信頼確認: 送信は保留し、選択肢をチャットにボタンで出す
const page3 = await browser.newPage({ viewport: { width: 1280, height: 820 } });

page3.on("pageerror", (e) => console.log("PAGEERROR:", e.message));
await page3.goto(BASE_URL);
await page3.waitForSelector(".pane-mode-switch");
await page3.click('.pane-mode-switch button[data-mode="chat"]');
await page3.waitForTimeout(300);
await page3.fill(".chat-input", "after trust");
await page3.keyboard.press("Enter");
// claude の起動直後に信頼確認が出る（実機と同じ順序）
await page3.waitForFunction(() => (window.__ptyWrites ?? []).some((w) => w.data === "claude\r"));
await page3.evaluate(() => { window.__mockPtyAgentAll = "claude"; });
await page3.evaluate(() => window.__ptyPushAll(
  "\r\n Do you trust the files in this folder?\r\n\r\n ❯ 1. Yes, proceed\r\n   2. No, exit\r\n\r\n Enter to confirm\r\n"));
await page3.waitForSelector(".chat-choice", { timeout: 5000 }).catch(() => {});
check("trust menu is shown as chat buttons", (await page3.locator(".chat-choice").count()) === 2);
check("localized question excludes startup output", await page3.textContent(".chat-choice-question") === "このフォルダ内のファイルを信頼しますか？");
await page3.waitForTimeout(2500);
check("message is held while the menu is open", !(await page3.evaluate(() => (window.__ptyWrites ?? []).some((w) => w.data.includes("after trust")))));
await page3.locator(".chat-choice").first().click();
await page3.waitForTimeout(100);
check("choosing the selected option sends Enter", await page3.evaluate(() => (window.__ptyWrites ?? []).some((w) => w.data === "\r")));
// 回答で画面が進んだことを模す
await page3.evaluate(() => window.__ptyPushAll("\x1b[2J\x1b[H Welcome to Claude Code\r\n > "));
await page3.waitForFunction(() => (window.__ptyWrites ?? []).some((w) => w.data.includes("after trust")), null, { timeout: 5000 }).catch(() => {});
check("message is sent after the menu is answered", await page3.evaluate(() => (window.__ptyWrites ?? []).some((w) => w.data.includes("after trust"))));
await page3.close();

// 再起動後など claude が止まっている: 保存済みの会話を --resume で再開してから送る
const RID = "12345678-aaaa-4bbb-8ccc-1234567890ab";
const page4 = await browser.newPage({ viewport: { width: 1280, height: 820 } });
await page4.addInitScript((id) => {
  window.__mockSessionLoad = JSON.stringify({ version: 5, activeId: "r", workspaces: [
    { id: "r", name: "R", shellKind: "default", broadcast: false,
      root: { kind: "leaf", title: "r", chat: { mode: "chat", sessionId: id, entries: [] } } },
  ] });
}, RID);
await page4.goto(BASE_URL);
await page4.waitForSelector(".chat-input");
await page4.fill(".chat-input", "continue");
await page4.keyboard.press("Enter");
await page4.waitForFunction(() => (window.__ptyWrites ?? []).some((w) => w.data.startsWith("claude")), null, { timeout: 5000 }).catch(() => {});
check("stopped claude is resumed with the chat's conversation", await page4.evaluate((id) =>
  (window.__ptyWrites ?? []).some((w) => w.data === `claude --resume ${id}\r`), RID));
await page4.close();

// claude の実際の信頼確認（番号なし・既定は No）: 2番目を選ぶと ↓ + Enter
const page5 = await browser.newPage({ viewport: { width: 1280, height: 820 } });
await page5.goto(BASE_URL);
await page5.waitForSelector(".pane-mode-switch");
await page5.click('.pane-mode-switch button[data-mode="chat"]');
await page5.evaluate(() => { window.__mockPtyAgentAll = "claude"; });
await page5.evaluate(() => window.__ptyPushAll(
  "\x1b[2J\x1b[H Accessing workspace:\r\n\r\n /Users/me\r\n\r\n Quick safety check: Is this a project you trust?\r\n\r\n ❯ No, exit\r\n   Yes, I trust this folder\r\n\r\n enter to confirm · esc to cancel\r\n"));
await page5.fill(".chat-input", "x");
await page5.keyboard.press("Enter");
await page5.waitForSelector(".chat-choice", { timeout: 5000 }).catch(() => {});
const labels5 = await page5.locator(".chat-choice").allTextContents();
check("unnumbered trust menu is recognized", JSON.stringify(labels5) === JSON.stringify(["終了する", "信頼して続ける"]), JSON.stringify(labels5));
check("trust prompt shows the folder path separately",
  await page5.textContent(".chat-choice-question") === "このフォルダを信頼して作業を始めますか？" &&
  await page5.textContent(".chat-choice-detail") === "/Users/me");
await page5.locator(".chat-choice").nth(1).click();
await page5.waitForTimeout(100);
check("choosing the second option sends Down + Enter", await page5.evaluate(() => (window.__ptyWrites ?? []).some((w) => w.data === "\x1b[B\r")));
check("chat text was not typed into the menu", !(await page5.evaluate(() => (window.__ptyWrites ?? []).some((w) => w.data === "x"))));
check("no startup command is sent into a live menu", await page5.evaluate(() =>
  !window.__ptyWrites.some((w) => w.data.startsWith("claude"))));
await page5.evaluate(() => {
  window.__mockPtyAgentAll = null;
  window.__ptyPushAll("\x1b[2J\x1b[Hmock$ ");
});
await page5.waitForSelector(".chat-error", { timeout: 5000 });
check("exiting from the menu never submits the prompt to the shell", await page5.evaluate(() =>
  !window.__ptyWrites.some((w) => w.data.includes("x") || w.data === "\r")));
check("cancelled message is restored to the composer", await page5.inputValue(".chat-input") === "x");
await page5.close();
await page2.close();

// 非表示の復元ペインは、初めて表示された時点で会話を読み込む。
const hidden = await browser.newPage({ viewport: { width: 1280, height: 820 } });
await hidden.addInitScript(() => {
  window.__mockSessionLoad = JSON.stringify({
    version: 5, activeId: "a", workspaces: [
      { id: "a", name: "Alpha", shellKind: "default", broadcast: false, root: { kind: "leaf" } },
      { id: "b", name: "Bravo", shellKind: "default", broadcast: false,
        root: { kind: "leaf", chat: { mode: "chat", sessionId: "1234abcd" } } },
    ],
  });
  window.__mockChatTranscript = { found: true, unchanged: false, size: 1, entries: [
    { role: "assistant", text: "restored conversation" },
  ] };
});
await hidden.goto(BASE_URL);
await hidden.waitForSelector(".workspace-layer[hidden] .pane.view-chat", { state: "attached" });
await hidden.evaluate(() => {
  const id = document.querySelector(".workspace-layer[hidden] .pane").dataset.paneId;
  window.__emit("pty:act", { id, busy: false, busyMs: 400, waiting: false });
});
check("hidden chat skips transcript reads on restore and idle", await hidden.evaluate(() => !window.__chatTranscriptCalls?.length));
await hidden.locator(".ws-item", { hasText: "Bravo" }).click();
await hidden.waitForSelector(".chat-assistant");
check("showing a restored chat loads its conversation", await hidden.textContent(".chat-assistant") === "restored conversation");
await hidden.close();

}
