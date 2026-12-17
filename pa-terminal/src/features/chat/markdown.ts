// Minimal, safe Markdown for chat replies: fenced code, headings, lists, paragraphs,
// inline code and bold. Builds DOM nodes with textContent only (no innerHTML).

export function renderMarkdown(src: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let para: string[] = [];
  let list: HTMLElement | null = null;

  const flushPara = () => {
    if (para.length) {
      const p = document.createElement("p");
      para.forEach((line, n) => {
        if (n) p.append(document.createElement("br"));
        appendInline(p, line);
      });
      frag.append(p);
      para = [];
    }
  };
  const flushList = () => {
    if (list) frag.append(list);
    list = null;
  };

  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      flushPara();
      flushList();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      i++; // closing fence
      const pre = document.createElement("pre");
      const c = document.createElement("code");
      c.textContent = code.join("\n");
      pre.append(c);
      frag.append(pre);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      const h = document.createElement("div");
      h.className = `chat-h chat-h${heading[1].length}`;
      appendInline(h, heading[2]);
      frag.append(h);
    } else if (bullet) {
      flushPara();
      const tag = bullet[1] ? "OL" : "UL";
      if (!list || list.tagName !== tag) {
        flushList();
        list = document.createElement(tag.toLowerCase());
      }
      const li = document.createElement("li");
      appendInline(li, bullet[2]);
      list.append(li);
    } else if (!line.trim()) {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line);
    }
    i++;
  }
  flushPara();
  flushList();
  return frag;
}

function appendInline(parent: HTMLElement, text: string) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) parent.append(text.slice(last, m.index));
    const tok = m[0];
    const el = document.createElement(tok.startsWith("`") ? "code" : "strong");
    el.textContent = tok.startsWith("`") ? tok.slice(1, -1) : tok.slice(2, -2);
    parent.append(el);
    last = m.index! + tok.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}
