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
export type ChoicePrompt = { question: string; detail: string; options: ChoiceOption[] };

const SCAN_LINES = 40;
/** ❯ は通常の入力欄にも現れる。記号と字下げだけでは選択肢と判定しない。 */
const CURSOR = /^(\s*)([❯›▶➤])\s+(\S.*)$/;
const NUMBER = /^\d+[.)]\s+/;
const MENU_HINT = /\benter\s+to\s+(?:confirm|select|accept|submit)\b|enter\s*で(?:確定|選択)/i;

/** 外枠だけ外す。コマンド内のパイプやパス中の記号は書き換えない。 */
function unbox(line: string): string {
  if (/^[\s╭╮╰╯─━┌┐└┘├┤═]+$/.test(line)) return "";
  return line.replace(/^(\s*)[│┃|](.*)[│┃|]\s*$/, "$1 $2").trimEnd();
}

const DETAIL_HEADER = /^(?:Accessing workspace:|Bash command|Shell command|Edit file|Create file|Read file)$/i;
const ACTIVITY = /^[✻✽✶✳✢✦✧✷✸✹✺✼✾✿⏺]|·\s*done\s+\d+:\d+/i;

/** 直前の質問段落と、同じ確認画面の作業対象を分ける。前のターンの末尾は拾わない。 */
function promptText(rows: string[], first: number): Pick<ChoicePrompt, "question" | "detail"> {
  let end = first;
  while (end && !rows[end - 1].trim()) end--;
  let start = end;
  while (start > 0) {
    const line = rows[start - 1].trim();
    if (!line || ACTIVITY.test(line) || CURSOR.test(line) || DETAIL_HEADER.test(line)) break;
    start--;
    if (/^(?:Do you |Would you |Allow |Quick safety check:)/i.test(line)) break;
  }
  const question = rows.slice(start, end).map((r) => r.trim()).join("\n");
  // 質問の後に説明が続く信頼確認もある。説明や許可対象のコマンドを落とさない。
  const questionLine = /^(?:Quick safety check:|Do you |Would you |Allow ).*[?？]$/i;
  for (let i = start - 1; i >= 0; i--) {
    const line = rows[i].trim();
    if (ACTIVITY.test(line) || CURSOR.test(line) || MENU_HINT.test(line)) break;
    if (DETAIL_HEADER.test(line)) {
      const body = rows.slice(i + 1, end);
      const index = body.findIndex((r) => questionLine.test(r.trim()));
      if (index >= 0) {
        const [title] = body.splice(index, 1);
        return { question: title.trim(), detail: body.join("\n").trim() };
      }
      return { question, detail: rows.slice(i + 1, start).join("\n").trim() };
    }
  }
  // コマンド見出しのない実行確認では直前の対象も併記する。
  if (/^(Do you want|Would you like) to proceed\?$/i.test(question)) {
    let from = start;
    while (from && !rows[from - 1].trim()) from--;
    while (from && rows[from - 1].trim() && !ACTIVITY.test(rows[from - 1].trim()) &&
           !CURSOR.test(rows[from - 1]) && !MENU_HINT.test(rows[from - 1])) from--;
    return { question, detail: rows.slice(from, start).join("\n").trim() };
  }
  return { question, detail: "" };
}

export function readChoicePrompt(term: Terminal): ChoicePrompt | null {
  const buf = term.buffer.active;
  // 画面の最下行ではなく「最後に文字がある行」から遡る（信頼確認は画面の上の方に出る）
  let end = buf.baseY + term.rows;
  while (end > buf.baseY && !(buf.getLine(end - 1)?.translateToString(true).trim())) end--;
  const rows: string[] = [];
  for (let i = Math.max(buf.baseY, end - SCAN_LINES); i < end; i++) {
    // xterm の自動折り返しを戻してから解析する。途中の空白は単語やパスの一部。
    let line = "";
    while (i + 1 < end && buf.getLine(i + 1)?.isWrapped) {
      line += buf.getLine(i)?.translateToString(false) ?? "";
      i++;
    }
    rows.push(unbox(line + (buf.getLine(i)?.translateToString(true) ?? "")));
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
  const numbered = NUMBER.test(m[3]);
  const optionAt = (i: number): string | null => {
    if (i === cur) return m[3];
    const row = rows[i];
    if (!row?.trim() || CURSOR.test(row) || MENU_HINT.test(row)) return null;
    if (!numbered && i < cur && /[?？:]$/.test(row)) return null;
    if (numbered && !NUMBER.test(row.trimStart())) return null;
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
  const after = rows.slice(last + 1).filter((r) => r.trim());
  if (after.length > 3) return null;
  // 画像パスと本文など、入力欄の折り返しも同じ桁に並ぶ。番号なしの場合は
  // 選択操作の案内が必要。信頼確認は案内行の描画前でも Enter を保留する。
  const trust = labels.some((s) => /^yes,? i trust this folder\b/i.test(s)) &&
    labels.some((s) => /^no,? exit\b/i.test(s));
  if (!numbered && !trust && !after.some((row) => MENU_HINT.test(row))) return null;
  const options = labels.map((label, i) => ({
    index: i,
    label: label.replace(NUMBER, ""),
    selected: first + i === cur,
  }));
  return { ...promptText(rows, first), options };
}

/** 現在の選択位置から target へ矢印で移動して Enter するキー列 */
export function choiceKeys(prompt: ChoicePrompt, target: number): string {
  const from = prompt.options.findIndex((o) => o.selected);
  const delta = target - (from < 0 ? 0 : from);
  const arrow = delta > 0 ? "\x1b[B" : "\x1b[A";
  return arrow.repeat(Math.abs(delta)) + "\r";
}
