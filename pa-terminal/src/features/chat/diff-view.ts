// ============================================================
// Pane diff view: files the AI changed, shown as +/- lines
// ============================================================
//
// Rust (agents/changes.rs) returns one git-style unified patch: the working-tree diff
// in a git repository, or the difference from a baseline recorded when the agent
// started otherwise. Binary files (xlsx, images, ...) only get an "Open" button.
// Refreshes only when the view is shown or the user asks: no polling.

import { invoke } from "@tauri-apps/api/core";
import { t } from "../../i18n";

// Serialize folder walks across panes, including resets and close during a pending capture.
let diffQueue = Promise.resolve();
function enqueueDiff(task: () => Promise<void>): Promise<void> {
  diffQueue = diffQueue.then(task).catch((e) => console.error("diff failed:", e));
  return diffQueue;
}

type ChangeDiff = { mode: "git" | "snapshot" | "none"; root?: string; patch: string; truncated: boolean };

type FilePatch = {
  path: string;
  status: "A" | "D" | "M";
  binary: boolean;
  lines: string[];
  adds: number;
  dels: number;
};

export type DiffHost = {
  readonly id: string;
  cwd(): string | undefined;
};

export class DiffView {
  readonly el: HTMLDivElement;
  private readonly host: DiffHost;
  private readonly headEl: HTMLDivElement;
  private readonly summaryEl: HTMLSpanElement;
  private readonly listEl: HTMLDivElement;
  private readonly resetBtn: HTMLButtonElement;
  private revision = 0;
  private closed = false;
  private baselineCwd?: string;
  private baselineReady = Promise.resolve();
  private readonly collapsed = new Set<string>();

  constructor(host: DiffHost) {
    this.host = host;
    this.el = document.createElement("div");
    this.el.className = "diff-pane";
    this.headEl = document.createElement("div");
    this.headEl.className = "diff-pane-head";
    this.summaryEl = document.createElement("span");
    this.summaryEl.className = "diff-pane-summary";
    const refresh = document.createElement("button");
    refresh.className = "chat-link";
    refresh.textContent = t("diff.refresh");
    refresh.onclick = () => void this.refresh();
    this.resetBtn = document.createElement("button");
    this.resetBtn.className = "chat-link";
    this.resetBtn.textContent = t("diff.resetBaseline");
    this.resetBtn.title = t("diff.resetBaselineTitle");
    this.resetBtn.onclick = () => void this.markBaseline(true).then(() => this.refresh());
    this.headEl.append(this.summaryEl, this.resetBtn, refresh);
    this.listEl = document.createElement("div");
    this.listEl.className = "diff-pane-list";
    this.el.append(this.headEl, this.listEl);
  }

  /** git 外のフォルダーで、AI が触る前の内容を記録する（記録済みなら何もしない） */
  async markBaseline(force = false) {
    const cwd = this.host.cwd();
    if (this.closed || !cwd) return;
    if (!force && this.baselineCwd === cwd) return this.baselineReady;
    this.baselineCwd = cwd;
    this.baselineReady = enqueueDiff(async () => {
      if (this.closed) return;
      try {
        await invoke("change_baseline", { key: this.host.id, cwd, force });
      } catch (e) {
        this.baselineCwd = undefined;
        throw e;
      }
    });
    return this.baselineReady;
  }

  async refresh() {
    if (this.closed) return;
    const revision = ++this.revision;
    const cwd = this.host.cwd() ?? "";
    this.summaryEl.textContent = t("diff.loading");
    this.listEl.replaceChildren();
    await enqueueDiff(async () => {
      if (revision !== this.revision) return;
      try {
        const d = await invoke<ChangeDiff>("change_diff", { key: this.host.id, cwd });
        if (revision === this.revision) this.render(d);
      } catch (e) {
        if (revision === this.revision) this.summaryEl.textContent = String(e);
      }
    });
  }

  forget() {
    this.closed = true;
    this.revision++;
    if (this.baselineCwd) void enqueueDiff(() => invoke("change_forget", { key: this.host.id }));
  }

  private render(d: ChangeDiff) {
    this.resetBtn.hidden = d.mode === "git";
    if (d.mode === "none") {
      this.summaryEl.textContent = t("diff.noBaseline");
      const start = document.createElement("button");
      start.className = "diff-start";
      start.textContent = t("diff.startRecording");
      start.onclick = () => void this.markBaseline(true).then(() => this.refresh());
      this.listEl.replaceChildren(start);
      return;
    }
    // A small patch of mostly blank lines can still create hundreds of thousands of DOM nodes.
    const lines = d.patch.split("\n", 10001);
    const clipped = lines.length > 10000;
    const files = parsePatch(clipped ? lines.slice(0, 10000).join("\n") : d.patch);
    const adds = files.reduce((n, f) => n + f.adds, 0);
    const dels = files.reduce((n, f) => n + f.dels, 0);
    const source = d.mode === "git" ? t("diff.sourceGit") : t("diff.sourceSnapshot");
    this.summaryEl.textContent = `${source} · ${t("diff.fileCount", { n: String(files.length) })}  +${adds} −${dels}${d.truncated || clipped ? ` · ${t("diff.truncated")}` : ""}`;
    if (!files.length) {
      const empty = document.createElement("div");
      empty.className = "diff-empty";
      empty.textContent = t("diff.noChanges");
      this.listEl.replaceChildren(empty);
      return;
    }
    this.listEl.replaceChildren(...files.map((f) => this.renderFile(f, d.root)));
  }

  private renderFile(f: FilePatch, root: string | undefined): HTMLDivElement {
    const box = document.createElement("div");
    box.className = "diff-file";
    const head = document.createElement("div");
    head.className = "diff-file-head";
    const status = document.createElement("span");
    status.className = `diff-status diff-status-${f.status}`;
    status.textContent = f.status;
    const name = document.createElement("span");
    name.className = "diff-file-name";
    name.textContent = f.path;
    const counts = document.createElement("span");
    counts.className = "diff-counts";
    if (!f.binary) {
      const a = document.createElement("span");
      a.className = "diff-add-count";
      a.textContent = `+${f.adds}`;
      const r = document.createElement("span");
      r.className = "diff-del-count";
      r.textContent = `−${f.dels}`;
      counts.append(a, r);
    }
    head.append(status, name, counts);
    if (root && f.status !== "D" && !f.path.split(/[\\/]/).includes("..")) {
      const open = document.createElement("button");
      open.className = "chat-link";
      open.textContent = t("diff.open");
      open.onclick = (e) => {
        e.stopPropagation();
        const sep = root.includes("\\") ? "\\" : "/";
        const path = `${root.replace(/[\\/]+$/, "")}${sep}${f.path}`;
        void invoke("open_path", { path }).catch((err) => console.error("open_path failed:", err));
      };
      head.append(open);
    }
    const body = document.createElement("div");
    body.className = "diff-file-body";
    if (f.binary) {
      const note = document.createElement("div");
      note.className = "diff-binary";
      note.textContent = t("diff.binary");
      body.append(note);
    } else {
      for (const line of f.lines) {
        const row = document.createElement("div");
        const kind = line.startsWith("@@") ? "hunk" : line[0] === "+" ? "add" : line[0] === "-" ? "del" : "ctx";
        row.className = `diff-line diff-${kind}`;
        row.textContent = line || " ";
        body.append(row);
      }
    }
    const key = f.path;
    body.hidden = this.collapsed.has(key);
    head.onclick = () => {
      body.hidden = !body.hidden;
      if (body.hidden) this.collapsed.add(key);
      else this.collapsed.delete(key);
    };
    box.append(head, body);
    return box;
  }
}

const unquote = (p: string) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p);

/** git 形式の unified patch をファイル単位に分ける */
export function parsePatch(patch: string): FilePatch[] {
  const files: FilePatch[] = [];
  let cur: FilePatch | undefined;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    const header = /^diff --git (?:"?a\/)(.+?)"? (?:"?b\/)(.+?)"?$/.exec(line);
    if (header) {
      cur = { path: unquote(header[2]), status: "M", binary: false, lines: [], adds: 0, dels: 0 };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (!inHunk) {
      if (line.startsWith("new file")) cur.status = "A";
      else if (line.startsWith("deleted file")) cur.status = "D";
      else if (line.startsWith("Binary files")) {
        cur.binary = true;
        if (/^Binary files \/dev\/null /.test(line)) cur.status = "A";
        else if (/ and \/dev\/null differ$/.test(line)) cur.status = "D";
      } else if (line.startsWith("--- /dev/null")) cur.status = "A";
      else if (line.startsWith("+++ /dev/null")) cur.status = "D";
      if (!line.startsWith("@@")) continue;
      inHunk = true;
    }
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    if (line.startsWith("+")) cur.adds++;
    else if (line.startsWith("-")) cur.dels++;
    cur.lines.push(line);
  }
  for (const f of files) {
    while (f.lines.length && f.lines[f.lines.length - 1] === "") f.lines.pop();
  }
  return files;
}
