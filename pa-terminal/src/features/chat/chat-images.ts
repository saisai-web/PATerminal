import { invoke } from "@tauri-apps/api/core";
import { t } from "../../i18n";
import { imageMime } from "../explorer/file-viewer";

export type ChatImage = { file?: File; path?: string; preview: HTMLImageElement };

const MAX_IMAGES = 8;
let reads = Promise.resolve();

/** Keep clipboard files in memory until Send. A dropped file already has a CLI-readable path. */
export class ChatImages {
  readonly el = document.createElement("div");
  private images: ChatImage[] = [];

  constructor(private input: HTMLTextAreaElement, private changed: () => void) {
    this.el.className = "chat-images";
    input.addEventListener("paste", (event) => {
      if (!event.clipboardData || !this.addFiles(event.clipboardData)) return;
      event.preventDefault();
    });
  }

  get length() {
    return this.images.length;
  }

  addFiles(data: DataTransfer): boolean {
    const files = data.files.length ? Array.from(data.files) : Array.from(data.items)
      .map((item) => item.getAsFile()).filter((file): file is File => !!file);
    const images = files.filter((file) => file.type.startsWith("image/") || (!file.type && imageMime(file.name)));
    for (const file of images) this.add(file);
    return images.length > 0;
  }

  addPaths(paths: string[]) {
    for (const path of paths) {
      if (/[\x00-\x1f\x7f]/.test(path)) continue;
      if (imageMime(path)) this.add(path);
      else this.input.setRangeText(`"${path}" `, this.input.selectionStart, this.input.selectionEnd, "end");
    }
    this.changed();
    this.input.focus({ preventScroll: true });
  }

  private add(source: string | File) {
    if (this.length >= MAX_IMAGES) {
      this.error(t("issue.createTooManyFiles", { count: String(MAX_IMAGES) }));
      return;
    }
    const preview = new Image();
    const image: ChatImage = typeof source === "string" ? { path: source, preview } : { file: source, preview };
    preview.alt = typeof source === "string" ? source.split(/[\\/]/).pop()! : source.name;
    preview.title = preview.alt;
    this.images.push(image);
    this.render();
    reads = reads.then(async () => {
      if (!preview.isConnected) return;
      const blob = typeof source === "string"
        ? new Blob([await invoke<ArrayBuffer>("fs_read_image", { path: source })], { type: imageMime(source)! })
        : source;
      if (!preview.isConnected) return;
      const url = URL.createObjectURL(blob);
      preview.onload = preview.onerror = () => URL.revokeObjectURL(url);
      preview.src = url;
    }).catch((error) => {
      preview.title = t("file.readError", { error: String(error) });
    });
  }

  private error(text: string) {
    const note = document.createElement("span");
    note.className = "chat-error";
    note.textContent = text;
    this.el.querySelector(".chat-error")?.remove();
    this.el.append(note);
  }

  take(): ChatImage[] {
    const images = this.images;
    this.images = [];
    this.render();
    return images;
  }

  restore(images: ChatImage[]) {
    this.images.unshift(...images);
    this.render();
  }

  private render() {
    this.el.replaceChildren(...this.images.map((image) => {
      const item = document.createElement("div");
      item.className = "chat-image";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.title = t("issue.createRemoveFile", { name: image.preview.alt });
      remove.setAttribute("aria-label", remove.title);
      remove.onclick = () => {
        this.images = this.images.filter((entry) => entry !== image);
        this.render();
        this.input.focus({ preventScroll: true });
      };
      item.append(image.preview, remove);
      return item;
    }));
    this.changed();
  }
}

export async function imagePrompt(images: ChatImage[], text: string): Promise<string> {
  const refs: string[] = [];
  for (const image of images) {
    if (!image.path && image.file) {
      if (image.file.size > 20 * 1024 * 1024) throw new Error("Image is larger than 20 MB");
      image.path = await invoke<string>("chat_store_image", await image.file.arrayBuffer());
    }
    if (!image.path || /[\x00-\x1f\x7f]/.test(image.path)) throw new Error("Invalid image path");
    const path = /^[a-z]:/i.test(image.path) ? image.path.replace(/\\/g, "/") : image.path;
    refs.push(/\s|"/.test(path) ? `@${JSON.stringify(path)}` : `@${path}`);
  }
  return [...refs, text].join(" ").trim();
}
