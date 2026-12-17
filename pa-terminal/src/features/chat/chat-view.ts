// ============================================================
// Chat mode: a conversational skin over the terminal's claude
// ============================================================
//
// The terminal is always the real input. Sending from the chat pastes the text into
// the pane's PTY and presses Enter, exactly as if it were typed there (starting
// `claude` first when nothing is running). The chat log is rebuilt from claude's
// conversation file (Rust: agents/transcript.rs), so turns typed in the terminal and
// turns sent from the chat show up in both places.
//
// Re-reading happens when the chat is shown, when the terminal output goes idle, and
// on a short timer only while the chat is visible and the pane is working. The read
// is skipped when the file size has not changed. No subprocesses are started here.

import { invoke } from "@tauri-apps/api/core";
import { getLang, t } from "../../i18n";
import { jaTerminalChoices } from "../../i18n/ja";
import type { ChatEntry, PaneChatState, PaneViewMode } from "../../workspace/types";
import { ChatImages, imagePrompt, type ChatImage } from "./chat-images";
import { renderMarkdown } from "./markdown";
import { micButton } from "./dictation";
import { choiceKeys, type ChoicePrompt } from "./terminal-prompt";

// 表示中の複数ペインで同時に大きな JSON を受け取らない。
let transcriptQueue = Promise.resolve();
const LIVE_SYNC_MS = 1500;

export type ChatHost = {
  visible(): boolean;
  liveAgent(): Promise<string | null>;
  resetSession(): void;
  /** TUI の claude が使っている会話 ID（未検知なら undefined） */
  tuiSessionId(): string | undefined;
  /** ターミナルで動いているエージェント（claude / codex / なし） */
  agentKind(): string | undefined;
  /** ターミナルが作業中か / 承認などの応答待ちか */
  busy(): boolean;
  waiting(): boolean;
  /** ターミナル末尾に出ている選択肢（フォルダーの信頼確認・ツール承認など） */
  choicePrompt(): ChoicePrompt | null;
  /** ターミナルへ入力して Enter（claude が動いていなければ起動してから） */
  submit(text: string): Promise<void>;
  /** ペインの作業フォルダー（プロジェクトのカスタムコマンドを探す） */
  cwd(): string | undefined;
  /** ターミナルへ生の入力を送る（Esc で中断、/clear など） */
  sendRaw(data: string): void;
  onModeChange(mode: PaneViewMode): void;
  save(): void;
};

type SlashCommand = { name: string; scope: "user" | "project"; kind: "command" | "skill" };

/** claude の組み込みコマンド（候補に出す主なもの） */
const BUILTIN_COMMANDS = [
  "clear", "compact", "context", "cost", "init", "memory", "model", "review", "status", "agents", "mcp", "permissions",
];
const COMMANDS_TTL_MS = 30_000;

/** claude の会話を消すコマンド（Rust: transcript.rs の is_clear_command と揃える） */
export function isClearCommand(text: string): boolean {
  return /^\/(clear|reset|new)(\s|$)/.test(text.trim());
}

type PendingMessage = ChatEntry & { images: ChatImage[]; prompt: string };

export class ChatView {
  readonly el: HTMLDivElement;
  private readonly host: ChatHost;
  private readonly state: PaneChatState;
  private entries: ChatEntry[];
  private readonly logEl: HTMLDivElement;
  private readonly emptyEl: HTMLDivElement;
  private readonly statusEl: HTMLDivElement;
  private readonly agentEl: HTMLSpanElement;
  private readonly sessionEl: HTMLSpanElement;
  private readonly input: HTMLTextAreaElement;
  readonly images: ChatImages;
  private readonly sendBtn: HTMLButtonElement;
  private readonly modeBtns = new Map<PaneViewMode, HTMLButtonElement>();
  /** split で最後に触ったのがチャット側か（Pane.focus の振り分けに使う） */
  lastTouched = false;
  /** 送ったがまだ会話ファイルに現れていない入力（先に吹き出しだけ出す） */
  private pending: PendingMessage[] = [];
  // 会話ファイルへ反映された直後も、自分で添付した直近の画像はプレビューを維持する。
  private readonly sentImages = new Map<string, PendingMessage>();
  private sending = false;
  private transcriptSize?: number;
  private transcriptId?: string;
  private syncing = false;
  private resync = false;
  private answering = false;
  private liveTimer = 0;
  private readonly cmdMenu: HTMLDivElement;
  private cmdItems: { name: string; custom?: SlashCommand }[] = [];
  private cmdIndex = 0;
  private customCommands = new Map<string, SlashCommand>();
  private commandsAt = 0;
  private commandsCwd?: string;

  constructor(host: ChatHost, saved: PaneChatState | undefined) {
    this.host = host;
    const mode = saved?.mode;
    this.state = {
      mode: mode === "chat" || mode === "split" || mode === "diff" ? mode : "tui",
      sessionId: saved?.sessionId,
    };
    this.entries = [];

    this.el = document.createElement("div");
    this.el.className = "chat-view";
    this.el.addEventListener("pointerdown", () => (this.lastTouched = true), true);

    this.logEl = document.createElement("div");
    this.logEl.className = "chat-log";
    this.emptyEl = document.createElement("div");
    this.emptyEl.className = "chat-empty";

    this.statusEl = document.createElement("div");
    this.statusEl.className = "chat-status";
    this.statusEl.hidden = true;

    const composer = document.createElement("div");
    composer.className = "chat-composer";
    this.input = document.createElement("textarea");
    this.input.className = "chat-input";
    this.input.rows = 3;
    this.input.placeholder = t("chat.placeholder");
    this.input.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (this.commandMenuKey(e)) return;
      // IME 変換確定の Enter では送らない
      if (e.key !== "Enter") return;
      if (e.shiftKey || e.altKey) return;
      e.preventDefault();
      void this.send();
    });
    this.input.addEventListener("input", () => {
      this.autosize();
      this.syncChrome();
      void this.updateCommandMenu();
    });
    this.input.addEventListener("blur", () => this.hideCommandMenu());
    this.sendBtn = document.createElement("button");
    this.sendBtn.className = "chat-send";
    this.sendBtn.onclick = () => {
      if (this.stopMode()) this.host.sendRaw("\x1b"); // claude / codex の中断
      else void this.send();
    };
    this.images = new ChatImages(this.input, () => this.syncChrome());
    this.el.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    });
    this.el.addEventListener("drop", (e) => {
      if (!e.dataTransfer || !this.images.addFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      this.lastTouched = true;
      this.focus();
    });
    const box = document.createElement("div");
    box.className = "chat-input-box";
    box.append(this.images.el, this.input, micButton("chat-mic", () => this.focus()), this.sendBtn);

    const opts = document.createElement("div");
    opts.className = "chat-options";
    this.agentEl = document.createElement("span");
    this.agentEl.className = "chat-agent";
    this.sessionEl = document.createElement("span");
    this.sessionEl.className = "chat-session";
    const newChat = this.button(t("chat.new"), () => this.newConversation());
    newChat.title = t("chat.newTitle");
    opts.append(this.agentEl, this.sessionEl, newChat);
    this.cmdMenu = document.createElement("div");
    this.cmdMenu.className = "chat-cmd-menu";
    this.cmdMenu.hidden = true;
    composer.append(this.cmdMenu, box, opts);

    this.el.append(this.logEl, this.statusEl, composer);
    this.renderLog();
    this.syncChrome();
  }

  /** ペインバーへ置く Terminal / Chat / Terminal & Chat / diff の切り替え */
  buildModeSwitch(): HTMLDivElement {
    const wrap = document.createElement("div");
    wrap.className = "pane-mode-switch";
    const modes: [PaneViewMode, string][] = [
      ["tui", t("chat.modeTui")],
      ["chat", t("chat.modeChat")],
      ["split", t("chat.modeSplit")],
      ["diff", t("chat.modeDiff")],
    ];
    for (const [mode, label] of modes) {
      const b = document.createElement("button");
      b.textContent = label;
      b.dataset.mode = mode;
      b.onmousedown = (e) => e.stopPropagation();
      b.onclick = (e) => {
        e.stopPropagation();
        this.setMode(mode);
      };
      this.modeBtns.set(mode, b);
      wrap.append(b);
    }
    this.syncModeButtons();
    return wrap;
  }

  /** チャットが表示している claude の会話 ID（再開に使う） */
  get sessionId(): string | undefined {
    return this.host.tuiSessionId() ?? this.state.sessionId;
  }

  get mode(): PaneViewMode {
    return this.state.mode;
  }

  setMode(mode: PaneViewMode) {
    if (this.state.mode === mode) return;
    this.state.mode = mode;
    this.lastTouched = mode === "chat";
    this.syncModeButtons();
    this.host.onModeChange(mode);
    this.host.save();
    if (this.visible()) this.onShown();
    else this.stopLive();
  }

  snapshot(): PaneChatState | undefined {
    // 本文は claude の会話ファイルから再構築する。session.json への二重保存を避ける。
    if (this.state.mode === "tui" && !this.state.sessionId) return undefined;
    return { ...this.state };
  }

  focus() {
    this.input.focus({ preventScroll: true });
  }

  wantsFocus(): boolean {
    return this.state.mode === "chat" || (this.state.mode === "split" && this.lastTouched);
  }

  /** ターミナルの出力が流れ始めた / 静止した（Pane から） */
  onTerminalActivity() {
    if (!this.visible()) return;
    this.syncChrome();
    void this.syncFromTranscript();
    this.scheduleLive();
  }

  destroy() {
    this.stopLive();
  }

  // ---- sending ----

  private async send() {
    // 貼り付けの終了シーケンスなどを PTY の操作キーとして解釈させない。
    const text = this.input.value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
    if ((!text && !this.images.length) || this.sending) return;
    this.hideCommandMenu();
    // /clear はチャットの表示も一緒に消す（新しいチャットと同じ）
    if (isClearCommand(text) && !this.images.length && this.host.agentKind() === "claude") {
      this.input.value = "";
      this.autosize();
      if (await this.newConversation(text)) return;
      this.input.value = text;
      this.autosize();
    }
    this.sending = true;
    this.input.value = "";
    this.autosize();
    const images = this.images.take();
    const pending: PendingMessage = { role: "user", text, images, prompt: images.length ? "" : text };
    this.pending.push(pending);
    this.renderLog();
    this.syncChrome();
    this.scheduleLive();
    try {
      if (images.length) pending.prompt = await imagePrompt(images, text);
      await this.host.submit(pending.prompt);
    } catch (e) {
      this.pending = this.pending.filter((entry) => entry !== pending);
      if (images.length) this.images.restore(images);
      if (!this.input.value) {
        this.input.value = text;
        this.autosize();
      }
      this.entries.push({ role: "error", text: String(e) });
      this.renderLog();
    } finally {
      this.sending = false;
      this.syncChrome();
      this.scheduleLive();
    }
  }

  /** 入力欄が空で作業中なら、送信ボタンは中断ボタンになる */
  private stopMode(): boolean {
    return this.host.busy() && !this.sending && !this.images.length && !this.input.value.trim();
  }

  private async newConversation(command = "/clear"): Promise<boolean> {
    if (this.sending || this.host.agentKind() !== "claude") return false;
    const agent = await this.host.liveAgent().catch(() => null);
    if (agent !== "claude" || !this.visible() || this.sending || this.host.choicePrompt() || this.host.waiting()) return false;
    this.host.resetSession();
    this.host.sendRaw(`${command}\r`);
    this.clearLog();
    this.focus();
    return true;
  }

  /** ターミナルで /clear が打たれた（Pane から）。会話 ID の付け替えは Pane 側で済ませる */
  onTerminalClear() {
    this.clearLog();
  }

  private clearLog() {
    this.entries = [];
    this.pending = [];
    this.sentImages.clear();
    this.state.sessionId = undefined;
    this.transcriptSize = undefined;
    this.transcriptId = undefined;
    this.renderLog();
    this.syncChrome();
    this.host.save();
  }

  // ---- slash-command suggestions ----

  private async loadCommands(): Promise<void> {
    const cwd = this.host.cwd();
    if (cwd === this.commandsCwd && Date.now() - this.commandsAt < COMMANDS_TTL_MS) return;
    this.commandsCwd = cwd;
    this.commandsAt = Date.now();
    try {
      const list = await invoke<SlashCommand[]>("chat_slash_commands", { cwd: cwd ?? null });
      this.customCommands = new Map(list.map((c) => [c.name, c]));
    } catch (e) {
      console.error("chat_slash_commands failed:", e);
    }
  }

  private async updateCommandMenu() {
    const m = /^\/(\S*)$/.exec(this.input.value);
    if (!m) return this.hideCommandMenu();
    await this.loadCommands();
    const m2 = /^\/(\S*)$/.exec(this.input.value);
    if (!m2) return this.hideCommandMenu();
    const q = m2[1].toLowerCase();
    const custom = [...this.customCommands.values()]
      .filter((c) => c.name.toLowerCase().includes(q))
      .map((c) => ({ name: c.name, custom: c }));
    const builtin = BUILTIN_COMMANDS.filter((n) => n.startsWith(q) && !this.customCommands.has(n)).map((name) => ({ name }));
    // 前方一致を先に。カスタムを組み込みより上に出す
    const starts = (n: string) => (n.toLowerCase().startsWith(q) ? 0 : 1);
    custom.sort((a, b) => starts(a.name) - starts(b.name));
    this.cmdItems = [...custom, ...builtin].slice(0, 10);
    this.cmdIndex = 0;
    this.renderCommandMenu();
  }

  private renderCommandMenu() {
    this.cmdMenu.hidden = this.cmdItems.length === 0;
    this.cmdMenu.replaceChildren(
      ...this.cmdItems.map((item, i) => {
        const row = document.createElement("div");
        row.className = `chat-cmd-item${i === this.cmdIndex ? " is-active" : ""}`;
        const name = document.createElement("span");
        name.className = "chat-cmd-name";
        name.textContent = `/${item.name}`;
        // 説明文はコマンド作者の言語のままで表示言語に合わせられないため、名前と種類だけ出す
        row.append(name, this.commandBadge(item.custom));
        // blur より先に選ぶ
        row.onmousedown = (e) => {
          e.preventDefault();
          this.pickCommand(i);
        };
        return row;
      }),
    );
    this.cmdMenu.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }

  private commandBadge(custom: SlashCommand | undefined): HTMLSpanElement {
    const badge = document.createElement("span");
    badge.className = `chat-cmd-badge${custom ? " is-custom" : ""}`;
    badge.textContent = !custom
      ? t("chat.cmdBuiltin")
      : custom.kind === "skill" ? t("chat.cmdSkill") : t("chat.cmdCustom");
    if (custom) badge.title = custom.scope === "project" ? t("chat.cmdProject") : t("chat.cmdUser");
    return badge;
  }

  private commandMenuKey(e: KeyboardEvent): boolean {
    if (this.cmdMenu.hidden || !this.cmdItems.length) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const n = this.cmdItems.length;
      this.cmdIndex = (this.cmdIndex + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
      this.renderCommandMenu();
    } else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.altKey)) {
      // 入力済みの名前と完全に一致していれば Enter はそのまま送信
      if (e.key === "Enter" && this.input.value === `/${this.cmdItems[this.cmdIndex].name}`) {
        this.hideCommandMenu();
        return false;
      }
      this.pickCommand(this.cmdIndex);
    } else if (e.key === "Escape") {
      this.hideCommandMenu();
    } else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  }

  private pickCommand(i: number) {
    const item = this.cmdItems[i];
    if (!item) return;
    this.input.value = `/${item.name} `;
    this.input.setSelectionRange(this.input.value.length, this.input.value.length);
    this.hideCommandMenu();
    this.autosize();
    this.syncChrome();
  }

  private hideCommandMenu() {
    this.cmdItems = [];
    this.cmdMenu.hidden = true;
  }

  // ---- syncing with the terminal ----

  private visible(): boolean {
    return this.host.visible() && (this.state.mode === "chat" || this.state.mode === "split");
  }

  private onShown() {
    // 会話中のカスタムコマンドへ印を付けるため、一覧も読んでおく
    void this.loadCommands().then(() => this.renderLog());
    requestAnimationFrame(() => this.scrollLog());
    this.onTerminalActivity();
  }

  /** 表示中かつ作業中（または送信直後）の間だけ、短い間隔で読み直す */
  private scheduleLive() {
    if (this.liveTimer || !this.visible()) return;
    // / コマンドや Codex の入力は Claude のログに現れない。仮表示だけでは監視を続けない。
    if (!this.host.busy() && !this.sending) return;
    this.liveTimer = window.setTimeout(() => {
      this.liveTimer = 0;
      if (!this.visible()) return;
      this.syncChrome();
      void this.syncFromTranscript().then(() => this.scheduleLive());
    }, LIVE_SYNC_MS);
  }

  private stopLive() {
    if (this.liveTimer) window.clearTimeout(this.liveTimer);
    this.liveTimer = 0;
  }

  private async syncFromTranscript() {
    if (this.syncing) {
      this.resync = true;
      return;
    }
    const id = this.sessionId;
    if (!id) return;
    if (id !== this.transcriptId) {
      this.transcriptId = id;
      this.transcriptSize = undefined;
    }
    this.syncing = true;
    const read = async () => {
      if (!this.visible() || this.sessionId !== id) return;
      const r = await invoke<{ found: boolean; unchanged: boolean; size: number; entries: ChatEntry[] }>(
        "chat_transcript",
        { sessionId: id, knownSize: this.transcriptSize ?? null },
      );
      if (!this.visible() || !r.found || r.unchanged || this.transcriptId !== id || this.sessionId !== id) return;
      this.transcriptSize = r.size;
      if (this.state.sessionId !== id) {
        this.state.sessionId = id;
        this.host.save();
      }
      this.entries = r.entries;
      // 会話ファイルに現れた入力は仮表示から外す
      const users = new Set(r.entries.filter((e) => e.role === "user" || e.role === "command").map((e) => e.text.trim()));
      this.pending = this.pending.filter((p) => {
        if (!p.prompt || !users.has(p.prompt)) return true;
        if (p.images.length) {
          this.sentImages.set(p.prompt, p);
          if (this.sentImages.size > 8) this.sentImages.delete(this.sentImages.keys().next().value!);
        }
        return false;
      });
      this.renderLog();
    };
    transcriptQueue = transcriptQueue.then(read).catch((e) => console.error("chat_transcript failed:", e));
    await transcriptQueue;
    this.syncing = false;
    if (this.resync) {
      this.resync = false;
      if (this.visible()) void this.syncFromTranscript();
    }
  }

  // ---- rendering ----

  private renderLog() {
    const atBottom = this.logEl.scrollHeight - this.logEl.scrollTop - this.logEl.clientHeight < 40;
    const rows = this.entries.map((entry) => {
      const sent = entry.role === "user" ? this.sentImages.get(entry.text.trim()) : undefined;
      return this.renderEntry(sent ?? entry, sent?.images);
    });
    for (const p of this.pending) {
      const shown = p.text.startsWith("/") && !p.images.length ? { ...p, role: "command" as const } : p;
      const row = this.renderEntry(shown, p.images);
      row.classList.add("is-pending");
      rows.push(row);
    }
    this.logEl.replaceChildren(...rows, this.emptyEl);
    this.emptyEl.hidden = rows.length > 0;
    if (atBottom || this.pending.length) this.scrollLog();
  }

  private renderEntry(entry: ChatEntry, images?: ChatImage[]): HTMLDivElement {
    const row = document.createElement("div");
    row.className = `chat-msg chat-${entry.role}`;
    const body = document.createElement("div");
    body.className = "chat-body";
    if (entry.role === "assistant") body.append(renderMarkdown(entry.text));
    else if (entry.role === "command") {
      const name = entry.text.split(/\s/, 1)[0].slice(1);
      const line = document.createElement("span");
      line.className = "chat-cmd-name";
      line.textContent = entry.text;
      const custom = this.customCommands.get(name);
      body.append(line);
      if (custom || BUILTIN_COMMANDS.includes(name)) body.append(" ", this.commandBadge(custom));
    } else if (entry.role === "tool") {
      const name = document.createElement("span");
      name.className = "chat-tool-name";
      name.textContent = entry.tool ?? "tool";
      const detail = document.createElement("span");
      detail.className = "chat-tool-detail";
      detail.textContent = entry.text;
      body.append(name, detail);
    } else body.textContent = entry.text;
    if (images?.length) body.prepend(...images.map((image) => image.preview));
    row.append(body);
    return row;
  }

  private scrollLog() {
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }

  private autosize() {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight, 240)}px`;
  }

  refreshStatus() {
    if (this.visible()) this.syncChrome();
  }

  private syncChrome() {
    const waiting = this.host.waiting();
    this.el.classList.toggle("is-running", (this.host.busy() || this.sending) && !waiting);
    const stop = this.stopMode();
    this.sendBtn.textContent = stop ? "■" : "↑";
    this.sendBtn.title = stop ? t("chat.stop") : t("chat.send");
    this.renderStatus(waiting);
    const kind = this.host.agentKind();
    this.agentEl.textContent = kind ? t("chat.agentRunning", { agent: kind }) : t("chat.agentNone");
    const id = this.host.tuiSessionId() ?? this.state.sessionId;
    this.sessionEl.textContent = id ? `#${id.slice(0, 8)}` : "";
    this.sessionEl.title = id ?? "";
  }

  /**
   * ターミナルが選択肢を出していれば、その質問と選択肢をボタンで出す。
   * 選択肢として読めない入力待ちは、ターミナルを表示する案内だけにする。
   */
  private renderStatus(waiting: boolean) {
    const prompt = this.host.choicePrompt();
    const key = prompt ? JSON.stringify([this.mode, getLang(), prompt]) : waiting ? this.mode : "";
    if (this.statusEl.dataset.key === key) return;
    this.statusEl.dataset.key = key;
    this.statusEl.hidden = !key;
    this.statusEl.classList.toggle("is-choice", !!prompt);
    if (!key) {
      this.statusEl.replaceChildren();
      return;
    }
    if (!prompt) {
      this.statusEl.replaceChildren(t("chat.waiting"), " ");
      if (this.state.mode === "chat") {
        this.statusEl.append(this.button(t("chat.showTerminal"), () => this.setMode("split")));
      }
      return;
    }
    // 表示だけを整える。送信前の照合とカーソル移動はターミナルの原文を使う。
    const displayText = (text: string) => getLang() === "ja" ? jaTerminalChoices.get(text) ?? text : text;
    const q = document.createElement("div");
    q.className = "chat-choice-question";
    q.textContent = displayText(prompt.question) || t("chat.choose");
    this.statusEl.replaceChildren(q);
    if (prompt.detail) {
      const detail = document.createElement("div");
      detail.className = "chat-choice-detail";
      detail.textContent = prompt.detail;
      this.statusEl.append(detail);
    }
    const opts = document.createElement("div");
    opts.className = "chat-choice-options";
    for (const o of prompt.options) {
      const b = document.createElement("button");
      b.className = `chat-choice${o.selected ? " is-selected" : ""}`;
      b.textContent = displayText(o.label);
      if (b.textContent !== o.label) b.title = o.label;
      b.onclick = () => this.answer(prompt, o.index);
      opts.append(b);
    }
    if (this.mode === "chat") {
      opts.append(this.button(t("chat.showTerminal"), () => this.setMode("split")));
    }
    this.statusEl.append(opts);
  }

  /** 矢印キーで選んで Enter（番号付き・番号なしのどちらのメニューでも効く） */
  private async answer(prompt: ChoicePrompt, index: number) {
    if (this.answering) return;
    this.answering = true;
    try {
      // 表示後にターミナル側で選択が変わった場合、古い矢印や Enter は送らない。
      const agent = await this.host.liveAgent().catch(() => null);
      if (!this.visible() || !agent || JSON.stringify(this.host.choicePrompt()) !== JSON.stringify(prompt)) return;
      this.host.sendRaw(choiceKeys(prompt, index));
      await new Promise((resolve) => window.setTimeout(resolve, 400));
    } finally {
      this.answering = false;
      this.refreshStatus();
    }
  }

  private syncModeButtons() {
    for (const [mode, b] of this.modeBtns) b.classList.toggle("is-active", mode === this.state.mode);
  }

  private button(label: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement("button");
    b.className = "chat-link";
    b.textContent = label;
    b.onclick = onClick;
    return b;
  }
}
