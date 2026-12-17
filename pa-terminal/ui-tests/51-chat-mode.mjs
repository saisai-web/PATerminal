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

await page.close();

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
await page3.addInitScript(() => { window.__mockPtyAgentAll = "claude"; });
page3.on("pageerror", (e) => console.log("PAGEERROR:", e.message));
await page3.goto(BASE_URL);
await page3.waitForSelector(".pane-mode-switch");
await page3.click('.pane-mode-switch button[data-mode="chat"]');
await page3.waitForTimeout(300);
await page3.fill(".chat-input", "after trust");
await page3.keyboard.press("Enter");
// claude の起動直後に信頼確認が出る（実機と同じ順序）
await page3.waitForFunction(() => (window.__ptyWrites ?? []).some((w) => w.data === "claude\r"));
await page3.evaluate(() => window.__ptyPushAll(
  "\r\n Do you trust the files in this folder?\r\n\r\n ❯ 1. Yes, proceed\r\n   2. No, exit\r\n\r\n Enter to confirm\r\n"));
await page3.waitForSelector(".chat-choice", { timeout: 5000 }).catch(() => {});
check("trust menu is shown as chat buttons", (await page3.locator(".chat-choice").count()) === 2);
check("question text shown", (await page3.textContent(".chat-choice-question") ?? "").includes("trust the files"));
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
await page5.evaluate(() => window.__ptyPushAll(
  "\x1b[2J\x1b[H Accessing workspace:\r\n\r\n /Users/me\r\n\r\n Quick safety check: Is this a project you trust?\r\n\r\n ❯ No, exit\r\n   Yes, I trust this folder\r\n\r\n enter to confirm · esc to cancel\r\n"));
await page5.fill(".chat-input", "x");
await page5.keyboard.press("Enter");
await page5.waitForSelector(".chat-choice", { timeout: 5000 }).catch(() => {});
const labels5 = await page5.locator(".chat-choice").allTextContents();
check("unnumbered trust menu is recognized", JSON.stringify(labels5) === JSON.stringify(["No, exit", "Yes, I trust this folder"]), JSON.stringify(labels5));
await page5.locator(".chat-choice").nth(1).click();
await page5.waitForTimeout(100);
check("choosing the second option sends Down + Enter", await page5.evaluate(() => (window.__ptyWrites ?? []).some((w) => w.data === "\x1b[B\r")));
check("chat text was not typed into the menu", !(await page5.evaluate(() => (window.__ptyWrites ?? []).some((w) => w.data === "x"))));
await page5.close();
await page2.close();

}
