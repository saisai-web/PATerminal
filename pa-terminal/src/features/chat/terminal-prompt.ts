// Read a choice menu off the terminal screen, such as claude's folder trust check
// or a tool approval. Both shapes appear:
//
//   ❯ 1. Yes, proceed            ❯ No, exit
//     2. No, exit                  Yes, I trust this folder
//                                enter to confirm · esc to cancel
//
// The chat shows it as buttons, and a chat message is held back until the menu is gone,
// so the message is never typed into the menu (where its Enter would pick the default).

import type { Terminal } from "@xterm/xterm";

export type ChoiceOption = { index: number; label: string; selected: boolean };
export type ChoicePrompt = { question: string; options: ChoiceOption[] };

const SCAN_LINES = 40;
/** カーソル付きの行。claude の入力欄の "> " と区別するため ">" は含めない */
const CURSOR = /^(\s*)([❯›▶➤])\s+(\S.*)$/;
const NUMBER = /^\d+[.)]\s+/;

/** 枠線の文字を空白に置き換える（桁位置は保つ） */
function unbox(line: string): string {
  return line.replace(/[│┃|╭╮╰╯─━┌┐└┘├┤═]/g, " ").replace(/\s+$/, "");
}

export function readChoicePrompt(term: Terminal): ChoicePrompt | null {
  const buf = term.buffer.active;
  // 画面の最下行ではなく「最後に文字がある行」から遡る（信頼確認は画面の上の方に出る）
  let end = buf.baseY + term.rows;
  while (end > buf.baseY && !(buf.getLine(end - 1)?.translateToString(true).trim())) end--;
  const rows: string[] = [];
  for (let i = Math.max(0, end - SCAN_LINES); i < end; i++) {
    rows.push(unbox(buf.getLine(i)?.translateToString(true) ?? ""));
  }
  // 最後に現れるカーソル行
  let cur = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (CURSOR.test(rows[i])) {
      cur = i;
      break;
    }
  }
  if (cur < 0) return null;
  const m = CURSOR.exec(rows[cur])!;
  const col = rows[cur].length - m[3].length; // 選択肢テキストの開始桁
  const optionAt = (i: number): string | null => {
    const row = rows[i];
    if (row === undefined || !row.trim()) return null;
    if (CURSOR.test(row)) {
      const c = CURSOR.exec(row)!;
      return Math.abs(row.length - c[3].length - col) <= 1 ? c[3] : null;
    }
    const indent = row.length - row.trimStart().length;
    return Math.abs(indent - col) <= 1 ? row.trim() : null;
  };
  let first = cur;
  while (first > 0 && optionAt(first - 1) !== null) first--;
  let last = cur;
  while (last < rows.length - 1 && optionAt(last + 1) !== null) last++;
  const labels: string[] = [];
  for (let i = first; i <= last; i++) labels.push(optionAt(i)!);
  if (labels.length < 2 || labels.length > 9) return null;
  // メニューの下に長い出力が続いていれば、もう答え終わった古い画面
  const after = rows.slice(last + 1).filter((r) => r.trim()).length;
  if (after > 3) return null;
  const options = labels.map((label, i) => ({
    index: i,
    label: label.replace(NUMBER, ""),
    selected: first + i === cur,
  }));
  const question = rows
    .slice(Math.max(0, first - 12), first)
    .map((r) => r.trim())
    .filter(Boolean)
    .slice(-4)
    .join("\n");
  return { question, options };
}

/** 現在の選択位置から target へ矢印で移動して Enter するキー列 */
export function choiceKeys(prompt: ChoicePrompt, target: number): string {
  const from = prompt.options.findIndex((o) => o.selected);
  const delta = target - (from < 0 ? 0 : from);
  const arrow = delta > 0 ? "\x1b[B" : "\x1b[A";
  return arrow.repeat(Math.abs(delta)) + "\r";
}
