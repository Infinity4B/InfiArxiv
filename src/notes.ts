// Per-paper Markdown notes panel: edit / split / preview, auto-save with
// conflict detection, image paste & drop, paper region screenshot insertion,
// clickable infiarxiv:// backlinks, WebDAV conflict copy diff & resolution,
// and Markdown export.

import {
  ANNOTATION_COLORS,
  ANNOTATION_COLOR_META,
  normalizeColor,
  normalizeKind,
  removeAnnotationFromNote,
  upsertAnnotationInNote,
  type AnnotationColor,
  type AnnotationNoteInput,
} from "./annotationslogic";
import { markdownReady, renderNotesMarkdown } from "./markdown";
import { AnnotationsService, LibraryService, NotesService, type Annotation, type NoteConflict, type NoteData } from "./mygo";
import { fileManagerName, formatShortcut, revealInFileManager } from "./platform";
import {
  AutoSaver,
  appendMarkdownBlock,
  computeLineDiff,
  indentLines,
  insertFigureCapture,
  insertImageRef,
  isNoteImageFile,
  parsePaperLink,
  toggleWrap,
  type NotesViewMode,
  type PaperLinkTarget,
  type TextEdit,
} from "./noteslogic";
import { popupMenu, type MenuItem } from "./reader";
import { bytesToBase64 } from "./snip";
import { paperURL } from "./state";
import { clear, errorMessage, h, icon, iconButton, isIME, modal, relTime, run, setText, toast } from "./ui";

const VIEW_MODE_KEY = "notesViewMode";
const POLL_INTERVAL_MS = 2000;

function loadViewMode(): NotesViewMode {
  try {
    const v = localStorage.getItem(VIEW_MODE_KEY);
    if (v === "edit" || v === "preview" || v === "split" || v === "annotations") return v;
  } catch {
    // Ignore storage failures.
  }
  return "edit";
}

function saveViewMode(mode: NotesViewMode) {
  try {
    localStorage.setItem(VIEW_MODE_KEY, mode);
  } catch {
    // Ignore storage failures.
  }
}

export class NotesPanel {
  readonly el: HTMLElement;
  private toolbar: HTMLElement;
  private modeBtns: Record<NotesViewMode, HTMLButtonElement>;
  private snipBtn: HTMLButtonElement;
  private moreBtn: HTMLButtonElement;
  private bannerHost: HTMLElement;
  private workspace: HTMLElement;
  private blankState: HTMLElement;
  private emptyState: HTMLElement;
  private editor: HTMLTextAreaElement;
  private preview: HTMLElement;
  private annotationsView: HTMLElement;
  private annFilterBar: HTMLElement;
  private annListEl: HTMLElement;
  private footEl: HTMLElement;
  private statusEl: HTMLElement;
  private countEl: HTMLElement;
  private dropCue: HTMLElement;

  private paperId: string | null = null;
  private loadSeq = 0;
  private saveSeq = 0;
  private loadingPromise: Promise<void> | null = null;
  private loading = false;
  private baseHash = "";
  private diskText = "";
  private noteExists = false;
  private conflicts: NoteConflict[] = [];
  private externalConflict: NoteData | null = null;
  private mode: NotesViewMode = loadViewMode();
  private visible = false;
  private saveStatus: "empty" | "saved" | "dirty" | "saving" | "conflict" | "error" = "empty";
  private saver: AutoSaver;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private checkingExternal = false;
  private paperAnnotations: Annotation[] = [];
  private staleAnnotationIds = new Set<string>();
  private annColorFilter: AnnotationColor | "all" = "all";

  /** Called when user clicks an infiarxiv://paper/... backlink in preview. */
  onJumpPaper: ((target: PaperLinkTarget) => void) | null = null;
  /** Called when user clicks "截取论文区域". */
  onSnip: (() => void) | null = null;
  /** Called whenever a paper's note text changes (for search cache). */
  onNoteTextUpdated: ((paperId: string, text: string) => void) | null = null;
  /** Called when user deletes an annotation from the annotations list view. */
  onDeleteAnnotation: ((paperId: string, annotation: Annotation) => void) | null = null;

  constructor() {
    this.saver = new AutoSaver(() => this.persistCurrent(), 1000);

    const mkMode = (m: NotesViewMode, label: string) =>
      h("button.notes-mode-btn", { type: "button", onclick: () => this.setMode(m) }, label);
    this.modeBtns = {
      edit: mkMode("edit", "编辑"),
      split: mkMode("split", "分栏"),
      preview: mkMode("preview", "预览"),
      annotations: mkMode("annotations", "批注"),
    };
    this.snipBtn = iconButton("crop", "截取论文区域插入笔记", () => this.onSnip?.(), "notes-snip-btn");
    this.moreBtn = iconButton("more", "笔记菜单", (e) => this.openMenu(e.currentTarget as HTMLElement));
    this.moreBtn.setAttribute("aria-haspopup", "menu");

    this.toolbar = h(
      "div.notes-toolbar",
      h("div.notes-mode-seg", this.modeBtns.edit, this.modeBtns.split, this.modeBtns.preview, this.modeBtns.annotations),
      h("div.notes-actions", this.snipBtn, this.moreBtn),
    );

    this.bannerHost = h("div.notes-banners", { hidden: true });

    const fmtHint = `${formatShortcut({ mod: true, key: "b" })}/${formatShortcut({ mod: true, key: "i" })}`;
    this.editor = h("textarea.notes-editor", {
      spellcheck: false,
      placeholder: `写下这篇论文的笔记… 支持 Markdown、LaTeX 公式、${fmtHint}、粘贴或拖入图片`,
      oninput: () => this.onEditorInput(),
      onkeydown: (e: KeyboardEvent) => this.onEditorKeydown(e),
      onpaste: (e: ClipboardEvent) => void this.onEditorPaste(e),
    });

    this.preview = h("div.notes-preview.md", {
      onclick: (e: MouseEvent) => this.onPreviewClick(e),
    });
    this.annFilterBar = h("div.notes-ann-filters");
    this.annListEl = h("div.notes-ann-list");
    this.annotationsView = h("div.notes-ann-pane", this.annFilterBar, this.annListEl);

    this.emptyState = h(
      "div.notes-empty",
      icon("note", 28),
      h("p.notes-blank-title", "尚未打开论文"),
      h("p.muted.small", "打开一篇论文即可开始写笔记，支持插图、论文截图与外部编辑器同步。"),
    );

    this.blankState = h(
      "div.notes-blank",
      icon("note", 24),
      h("p.notes-blank-title", "尚未创建笔记"),
      h("p.muted.small", `直接输入即可开始写作，支持 Markdown、LaTeX 公式、${fmtHint}、粘贴或拖入图片。`),
    );

    this.workspace = h("div.notes-workspace", this.editor, this.blankState, this.preview, this.annotationsView);
    this.statusEl = h("span.notes-status");
    this.countEl = h("span.notes-count");
    this.footEl = h("div.notes-foot", this.statusEl, this.countEl);
    this.dropCue = h("div.notes-drop-cue", { hidden: true }, icon("image", 24), h("span", "松开以插入图片到笔记"));

    this.el = h(
      "div.notes-pane",
      this.toolbar,
      this.bannerHost,
      this.emptyState,
      this.workspace,
      this.footEl,
      this.dropCue,
    );

    this.setupDragDrop();
    this.applyMode();
    this.renderVisibility();
    this.renderStatus();

    void markdownReady.then(() => {
      if (this.paperId && this.mode !== "edit") this.renderPreview();
    });

    window.addEventListener("focus", () => {
      if (this.visible && this.paperId) void this.checkExternal();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && this.visible && this.paperId) void this.checkExternal();
    });
  }

  get currentPaperId(): string | null {
    return this.paperId;
  }

  /** setVisible notifies the panel whether it is currently shown in the right panel. */
  setVisible(show: boolean) {
    if (this.visible === show) return;
    this.visible = show;
    if (show) {
      if (this.paperId) void this.checkExternal();
      this.startPolling();
    } else {
      this.stopPolling();
    }
  }

  /** focus places focus in the editor (or preview if in preview-only mode). */
  focus() {
    if (!this.paperId) return;
    if (this.mode === "preview") this.preview.focus?.();
    else this.editor.focus();
  }

  /** flush immediately saves any pending edits for the current paper. */
  async flush(): Promise<boolean> {
    if (!this.paperId) return true;
    return this.saver.flush();
  }

  /** setPaper flushes the previous paper's note and loads id's notes.md. */
  async setPaper(id: string | null) {
    const seq = ++this.loadSeq;
    const prevId = this.paperId;
    this.saveSeq++;
    if (prevId && prevId !== id && this.saver.dirty && !this.externalConflict) {
      await this.saver.flush();
    }
    if (seq !== this.loadSeq) return;
    this.paperId = id;
    this.saver.reset();
    this.baseHash = "";
    this.diskText = "";
    this.noteExists = false;
    this.conflicts = [];
    this.externalConflict = null;
    this.paperAnnotations = [];
    this.staleAnnotationIds.clear();
    this.editor.value = "";
    this.loading = !!id;
    this.editor.readOnly = this.loading;
    this.renderBanners();
    this.renderVisibility();
    this.renderPreview();
    this.renderAnnotationsList();
    this.saveStatus = "empty";
    this.renderStatus();

    if (!id) {
      this.loadingPromise = null;
      return;
    }

    const loadingPromise = (async () => {
      const [note, anns] = await Promise.all([
        NotesService.get(id).catch((err) => {
          toast(`读取笔记失败：${errorMessage(err)}`, "error", 5000);
          return null;
        }),
        AnnotationsService.list(id).catch(() => null),
      ]);
      if (seq !== this.loadSeq || this.paperId !== id) return;
      if (anns) {
        this.paperAnnotations = anns;
        this.renderAnnotationsList();
      }
      if (note) this.applyLoadedNote(note);
    })();
    this.loadingPromise = loadingPromise;
    try {
      await loadingPromise;
    } finally {
      if (seq === this.loadSeq && this.paperId === id) {
        this.loading = false;
        this.loadingPromise = null;
        this.editor.readOnly = false;
      }
    }
  }

  private applyLoadedNote(note: NoteData) {
    this.baseHash = note.hash || "";
    this.diskText = note.text || "";
    this.noteExists = note.exists;
    this.conflicts = note.conflicts ?? [];
    this.externalConflict = null;
    this.editor.value = this.diskText;
    this.saver.reset();
    this.saveStatus = note.exists ? "saved" : "empty";
    this.renderBanners();
    this.renderPreview();
    this.renderStatus();
    if (this.paperId) this.onNoteTextUpdated?.(this.paperId, this.diskText);
  }

  /** checkExternal checks whether notes.md or its conflict copies changed on disk
   * (external editor, CLI, WebDAV sync). Never silently overwrites unsaved edits. */
  async checkExternal(targetPaperId?: string) {
    const id = this.paperId;
    if (!id || (targetPaperId && targetPaperId !== id)) return;
    if (this.checkingExternal || this.saver.saving || this.loading) return;
    const seenSaveSeq = this.saveSeq;
    const seenLoadSeq = this.loadSeq;
    this.checkingExternal = true;
    try {
      const fresh = await NotesService.get(id);
      if (seenSaveSeq !== this.saveSeq || seenLoadSeq !== this.loadSeq || this.saver.saving || this.loading) return;
      if (this.paperId !== id) return;
      const hashChanged = (fresh.hash || "") !== this.baseHash;
      const conflictsChanged =
        (fresh.conflicts?.length ?? 0) !== this.conflicts.length ||
        (fresh.conflicts ?? []).some((c, i) => c.name !== this.conflicts[i]?.name);

      if (!hashChanged && !conflictsChanged) return;

      this.conflicts = fresh.conflicts ?? [];
      if (!hashChanged) {
        this.renderBanners();
        return;
      }

      if (!this.saver.dirty) {
        // Editor is clean: refresh transparently from disk while preserving caret if focused.
        const wasFocused = document.activeElement === this.editor;
        const start = this.editor.selectionStart;
        const end = this.editor.selectionEnd;
        const scrollTop = this.editor.scrollTop;
        this.baseHash = fresh.hash || "";
        this.diskText = fresh.text || "";
        this.noteExists = fresh.exists;
        this.externalConflict = null;
        this.editor.value = this.diskText;
        this.saveStatus = fresh.exists ? "saved" : "empty";
        if (wasFocused) {
          const len = this.editor.value.length;
          this.editor.setSelectionRange(Math.min(start, len), Math.min(end, len));
          this.editor.scrollTop = scrollTop;
        }
        this.renderBanners();
        this.renderPreview();
        this.renderStatus();
        this.onNoteTextUpdated?.(id, this.diskText);
      } else {
        // Unsaved local edits exist: warn instead of overwriting.
        this.externalConflict = fresh;
        this.saveStatus = "conflict";
        this.renderBanners();
        this.renderStatus();
      }
    } catch {
      // Transient stat/read error; next check will retry.
    } finally {
      this.checkingExternal = false;
    }
  }

  /** setAnnotations updates the annotations shown in the "批注" tab for paperId. */
  setAnnotations(paperId: string, list: readonly Annotation[], staleIds?: ReadonlySet<string>) {
    if (paperId !== this.paperId) return;
    this.paperAnnotations = list.slice();
    if (staleIds) this.staleAnnotationIds = new Set(staleIds);
    this.renderAnnotationsList();
  }

  /** refreshAnnotations reloads annotations from Go when changed externally/sync. */
  async refreshAnnotations(targetPaperId?: string) {
    const id = this.paperId;
    if (!id || (targetPaperId && targetPaperId !== id)) return;
    const list = await AnnotationsService.list(id).catch(() => null);
    if (!list || this.paperId !== id) return;
    this.paperAnnotations = list;
    this.renderAnnotationsList();
  }

  /** upsertAnnotationBlock adds or updates an annotation block under "## 摘录"
   * in paperId's notes.md, skipping overwrite if manually edited by the user. */
  async upsertAnnotationBlock(paperId: string, next: AnnotationNoteInput, prev?: AnnotationNoteInput): Promise<boolean> {
    if (paperId === this.paperId) {
      if (this.loadingPromise) await this.loadingPromise;
      if (paperId !== this.paperId || this.loading || this.externalConflict) return false;
      const res = upsertAnnotationInNote(this.editor.value, paperId, next, prev);
      if (res.status === "skipped-manual" || res.text === this.editor.value) return false;
      this.editor.value = res.text;
      this.saver.markDirty();
      if (this.mode === "preview" || this.mode === "split") this.renderPreview();
      this.renderStatus();
      return this.saver.flush();
    }
    const cur = await NotesService.get(paperId).catch(() => null);
    if (!cur) return false;
    const res = upsertAnnotationInNote(cur.text, paperId, next, prev);
    if (res.status === "skipped-manual" || res.text === cur.text) return false;
    const saved = await NotesService.save(paperId, res.text, cur.hash || "");
    if (!saved.conflict) {
      this.onNoteTextUpdated?.(paperId, saved.note.text);
      return true;
    }
    return false;
  }

  /** removeAnnotationBlock removes an annotation block from paperId's notes.md
   * if it was not manually edited by the user. */
  async removeAnnotationBlock(paperId: string, prev: AnnotationNoteInput): Promise<boolean> {
    if (paperId === this.paperId) {
      if (this.externalConflict) return false;
      const res = removeAnnotationFromNote(this.editor.value, paperId, prev);
      if (res.status !== "removed" || res.text === this.editor.value) return false;
      this.editor.value = res.text;
      this.saver.markDirty();
      if (this.mode === "preview" || this.mode === "split") this.renderPreview();
      this.renderStatus();
      return this.saver.flush();
    }
    const cur = await NotesService.get(paperId).catch(() => null);
    if (!cur || !cur.exists) return false;
    const res = removeAnnotationFromNote(cur.text, paperId, prev);
    if (res.status !== "removed" || res.text === cur.text) return false;
    const saved = await NotesService.save(paperId, res.text, cur.hash || "");
    if (!saved.conflict) {
      this.onNoteTextUpdated?.(paperId, saved.note.text);
      return true;
    }
    return false;
  }

  /** showAnnotationsTab switches the notes panel to the "批注" list view. */
  showAnnotationsTab() {
    this.setMode("annotations");
  }

  /** appendMarkdown appends a Markdown block to paperId's note.
   * When paperId is the currently open note, merges cleanly with the editor buffer
   * and saves immediately; otherwise appends on the Go side. */
  async appendMarkdown(paperId: string, block: string): Promise<boolean> {
    if (paperId === this.paperId) {
      if (this.loadingPromise) await this.loadingPromise;
      if (paperId !== this.paperId || this.loading) return false;
      if (this.externalConflict) {
        // Disk already diverged; append directly on disk and refresh conflict snapshot.
        const appended = await run(() => NotesService.append(paperId, block));
        if (!appended || this.paperId !== paperId) return false;
        this.externalConflict = appended;
        this.onNoteTextUpdated?.(paperId, appended.text);
        this.renderBanners();
        return true;
      }
      const next = appendMarkdownBlock(this.editor.value, block);
      this.editor.value = next;
      this.editor.setSelectionRange(next.length, next.length);
      this.editor.scrollTop = this.editor.scrollHeight;
      this.saver.markDirty();
      this.renderPreview();
      this.renderStatus();
      return this.saver.flush();
    }
    const res = await run(() => NotesService.append(paperId, block));
    if (!res) return false;
    this.onNoteTextUpdated?.(paperId, res.text);
    return true;
  }

  /** insertCapture inserts a captured paper screenshot with its page backlink. */
  async insertCapture(paperId: string, filename: string, page: number) {
    if (this.paperId !== paperId) {
      await this.setPaper(paperId);
    }
    if (this.paperId !== paperId) return;
    const start = this.editor.selectionStart ?? this.editor.value.length;
    const end = this.editor.selectionEnd ?? this.editor.value.length;
    this.applyEdit(insertFigureCapture(this.editor.value, start, end, filename, paperId, page));
    await this.saver.flush();
  }

  /** handleDroppedPaths imports dropped image files from Finder into the current note. */
  async handleDroppedPaths(paths: readonly string[]) {
    if (!this.paperId) {
      toast("请先打开一篇论文后再插入图片", "info");
      return;
    }
    const imgs = paths.filter((p) => isNoteImageFile(p));
    if (imgs.length === 0) {
      toast("只支持插入 PNG、JPEG、GIF、WebP 图片", "info");
      return;
    }
    const id = this.paperId;
    for (const p of imgs) {
      const name = await run(() => NotesService.addImageFromPath(id, p));
      if (!name || this.paperId !== id) continue;
      this.insertImageAtCaret(name);
    }
    await this.saver.flush();
  }

  // ------------------------------------------------------------------ editing

  private setMode(mode: NotesViewMode) {
    if (this.mode === mode) return;
    this.mode = mode;
    saveViewMode(mode);
    this.applyMode();
    if (mode === "preview" || mode === "split") this.renderPreview();
    if (mode === "annotations") this.renderAnnotationsList();
    this.renderStatus();
  }

  private applyMode() {
    this.workspace.dataset.mode = this.mode;
    for (const [m, btn] of Object.entries(this.modeBtns) as [NotesViewMode, HTMLButtonElement][]) {
      btn.classList.toggle("active", m === this.mode);
      btn.setAttribute("aria-pressed", String(m === this.mode));
    }
  }

  private renderVisibility() {
    const hasPaper = !!this.paperId;
    this.emptyState.hidden = hasPaper;
    this.workspace.hidden = !hasPaper;
    this.snipBtn.disabled = !hasPaper;
    this.moreBtn.disabled = !hasPaper;
  }

  private onEditorInput() {
    if (!this.paperId) return;
    this.saver.markDirty();
    if (!this.externalConflict) this.saveStatus = "dirty";
    if (this.mode !== "edit") this.renderPreview();
    this.renderStatus();
  }

  private onEditorKeydown(e: KeyboardEvent) {
    if (isIME(e) || !this.paperId) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && !e.shiftKey) {
      const k = e.key.toLowerCase();
      if (k === "b") {
        e.preventDefault();
        this.applyEdit(toggleWrap(this.editor.value, this.editor.selectionStart, this.editor.selectionEnd, "**", "粗体"));
        return;
      }
      if (k === "i") {
        e.preventDefault();
        this.applyEdit(toggleWrap(this.editor.value, this.editor.selectionStart, this.editor.selectionEnd, "*", "斜体"));
        return;
      }
      if (k === "s") {
        e.preventDefault();
        void this.saver.flush();
        return;
      }
    }
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      this.applyEdit(indentLines(this.editor.value, this.editor.selectionStart, this.editor.selectionEnd, e.shiftKey));
    }
  }

  private applyEdit(edit: TextEdit) {
    this.editor.value = edit.value;
    this.editor.focus();
    this.editor.setSelectionRange(edit.start, edit.end);
    this.onEditorInput();
  }

  private insertImageAtCaret(filename: string) {
    const start = this.editor.selectionStart ?? this.editor.value.length;
    const end = this.editor.selectionEnd ?? this.editor.value.length;
    this.applyEdit(insertImageRef(this.editor.value, start, end, filename));
  }

  private async onEditorPaste(e: ClipboardEvent) {
    if (!this.paperId || !e.clipboardData) return;
    const files: File[] = [];
    for (const item of e.clipboardData.items) {
      if (item.kind === "file" && isNoteImageFile(item.type)) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length === 0) {
      for (const f of e.clipboardData.files) {
        if (isNoteImageFile(f.type) || isNoteImageFile(f.name)) files.push(f);
      }
    }
    if (files.length === 0) return;
    e.preventDefault();
    await this.insertImageFiles(files);
  }

  private async insertImageFiles(files: readonly File[]) {
    const id = this.paperId;
    if (!id) return;
    for (const f of files) {
      const buf = new Uint8Array(await f.arrayBuffer());
      const mime = f.type || "";
      const name = await run(() => NotesService.addImage(id, bytesToBase64(buf), mime));
      if (!name || this.paperId !== id) continue;
      this.insertImageAtCaret(name);
    }
    await this.saver.flush();
  }

  private setupDragDrop() {
    let depth = 0;
    const hideCue = () => {
      depth = 0;
      this.dropCue.hidden = true;
      this.el.classList.remove("img-dropping");
    };
    this.el.addEventListener("dragenter", (e) => {
      if (!this.paperId || !e.dataTransfer?.types?.includes("Files")) return;
      depth++;
      this.dropCue.hidden = false;
      this.el.classList.add("img-dropping");
    });
    this.el.addEventListener("dragover", (e) => {
      if (!this.paperId || !e.dataTransfer?.types?.includes("Files")) return;
      e.preventDefault();
      e.stopPropagation();
    });
    this.el.addEventListener("dragleave", () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) hideCue();
    });
    this.el.addEventListener("drop", (e) => {
      const had = !this.dropCue.hidden;
      hideCue();
      if (!this.paperId) return;
      const files = [...(e.dataTransfer?.files ?? [])].filter((f) => isNoteImageFile(f.type) || isNoteImageFile(f.name));
      if (files.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        void this.insertImageFiles(files);
      } else if (had) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
  }

  // ------------------------------------------------------------------ saving

  private async persistCurrent(): Promise<boolean> {
    const id = this.paperId;
    if (!id) return true;
    const saveSeq = ++this.saveSeq;
    const text = this.editor.value;
    const expectedHash = this.baseHash;
    this.saveStatus = "saving";
    this.renderStatus();
    try {
      const res = await NotesService.save(id, text, expectedHash);
      if (this.paperId !== id || saveSeq !== this.saveSeq) return true;
      if (res.conflict) {
        this.externalConflict = res.note;
        this.conflicts = res.note.conflicts ?? [];
        this.saveStatus = "conflict";
        this.renderBanners();
        this.renderStatus();
        return false;
      }
      this.baseHash = res.note.hash || "";
      this.diskText = res.note.text || "";
      this.noteExists = res.note.exists;
      this.conflicts = res.note.conflicts ?? [];
      this.externalConflict = null;
      this.saveStatus = res.note.exists ? "saved" : "empty";
      this.onNoteTextUpdated?.(id, this.diskText);
      this.renderBanners();
      this.renderStatus();
      return true;
    } catch (err) {
      if (this.paperId === id && saveSeq === this.saveSeq) {
        this.saveStatus = "error";
        this.renderStatus();
        toast(`保存笔记失败：${errorMessage(err)}`, "error", 5000);
      }
      return false;
    } finally {
      if (saveSeq === this.saveSeq) this.saveSeq++;
    }
  }

  private renderStatus() {
    const text = this.editor.value;
    const isBlankEdit = !!this.paperId && !text && this.mode === "edit";
    this.workspace.classList.toggle("is-blank", isBlankEdit);
    const hideFoot = !this.paperId || (this.saveStatus === "empty" && !text);
    this.footEl.hidden = hideFoot;
    if (!this.paperId) {
      setText(this.statusEl, "textContent", "");
      setText(this.countEl, "textContent", "");
      return;
    }
    const labels: Record<typeof this.saveStatus, string> = {
      empty: "尚未创建笔记",
      saved: "已保存",
      dirty: "未保存…",
      saving: "保存中…",
      conflict: "检测到外部修改冲突",
      error: "保存失败",
    };
    setText(this.statusEl, "textContent", labels[this.saveStatus]);
    this.statusEl.dataset.state = this.saveStatus;
    const chars = text.length;
    setText(this.countEl, "textContent", chars > 0 ? `${chars.toLocaleString()} 字` : "");
  }

  // ----------------------------------------------------------------- preview

  private renderPreview() {
    if (!this.paperId) {
      clear(this.preview);
      return;
    }
    const text = this.editor.value;
    if (!text.trim()) {
      clear(
        this.preview,
        h(
          "div.notes-blank.in-preview",
          icon("note", 24),
          h("p.notes-blank-title", "尚未创建笔记"),
          h("p.muted.small", "切换到「编辑」或「分栏」开始写作。"),
        ),
      );
      return;
    }
    const id = this.paperId;
    this.preview.innerHTML = renderNotesMarkdown(text, (file) => paperURL(id, file));
  }

  private renderAnnotationsList() {
    const activeCount = this.paperAnnotations.filter((a) => !a.deleted).length;
    setText(this.modeBtns.annotations, "textContent", activeCount > 0 ? `批注 (${activeCount})` : "批注");
    if (!this.paperId) {
      clear(this.annFilterBar);
      clear(this.annListEl);
      return;
    }

    const allAnns = this.paperAnnotations
      .filter((a) => !a.deleted)
      .slice()
      .sort((a, b) => a.page - b.page || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

    const filterBtns: HTMLElement[] = [
      h(
        "button.notes-ann-filter",
        {
          type: "button",
          class: this.annColorFilter === "all" ? "active" : "",
          onclick: () => {
            this.annColorFilter = "all";
            this.renderAnnotationsList();
          },
        },
        `全部 (${allAnns.length})`,
      ),
      ...ANNOTATION_COLORS.map((c) => {
        const count = allAnns.filter((a) => normalizeColor(a.color) === c).length;
        return h(
          "button.notes-ann-filter.swatch",
          {
            type: "button",
            class: this.annColorFilter === c ? "active" : "",
            title: `${ANNOTATION_COLOR_META[c].label}（${count}）`,
            disabled: count === 0 && this.annColorFilter !== c,
            onclick: () => {
              this.annColorFilter = this.annColorFilter === c ? "all" : c;
              this.renderAnnotationsList();
            },
          },
          h("span.notes-ann-dot", { style: { background: ANNOTATION_COLOR_META[c].swatch } }),
        );
      }),
    ];
    clear(this.annFilterBar, filterBtns);

    const shown =
      this.annColorFilter === "all"
        ? allAnns
        : allAnns.filter((a) => normalizeColor(a.color) === this.annColorFilter);

    if (shown.length === 0) {
      clear(
        this.annListEl,
        h("div.notes-ann-empty", h("p.muted.small", allAnns.length === 0 ? "在原文或译文中划选文字即可添加划线或批注。" : "当前颜色筛选下没有批注。")),
      );
      return;
    }

    const id = this.paperId;
    clear(
      this.annListEl,
      shown.map((ann) => {
        const color = normalizeColor(ann.color);
        const kind = normalizeKind(ann.kind);
        const stale = this.staleAnnotationIds.has(ann.id);
        const sideLabel = ann.side === "translation" ? "译文" : "原文";
        const kindLabel = kind === "underline" ? "下划线" : ann.comment?.trim() ? "批注" : "高亮";
        return h(
          "div.notes-ann-card",
          {
            style: `--ann-accent: ${ANNOTATION_COLOR_META[color].swatch}`,
            onclick: () => this.onJumpPaper?.({ paperId: id, page: ann.page, annotationId: ann.id }),
          },
          h(
            "div.notes-ann-head",
            h("span.notes-ann-page", `第 ${ann.page} 页`),
            h("span.notes-ann-meta", `${sideLabel} · ${kindLabel}`),
            stale ? h("span.notes-ann-stale", { title: "译文重新翻译后段落文字变动，无法精确定位" }, "失效") : null,
            h("span.spacer"),
            iconButton(
              "trash",
              "删除批注",
              (e) => {
                e.stopPropagation();
                this.onDeleteAnnotation?.(id, ann);
              },
              "notes-ann-del",
            ),
          ),
          ann.text?.trim() ? h("blockquote.notes-ann-quote", ann.text.trim()) : null,
          ann.comment?.trim() ? h("div.notes-ann-comment", ann.comment.trim()) : null,
        );
      }),
    );
  }

  private onPreviewClick(e: MouseEvent) {
    if (e.button !== 0) return;
    const a = (e.target as Element | null)?.closest<HTMLAnchorElement>("a[href]");
    if (!a) return;
    const rawHref = a.getAttribute("href") ?? a.href;
    const target = parsePaperLink(rawHref);
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    this.onJumpPaper?.(target);
  }

  // --------------------------------------------------------------- conflicts

  private renderBanners() {
    const items: HTMLElement[] = [];

    if (this.externalConflict) {
      const ext = this.externalConflict;
      items.push(
        h(
          "div.notes-banner.warn",
          h("div.notes-banner-msg", icon("alert", 14), h("span", "笔记已在外部被修改，当前编辑器有未保存更改")),
          h(
            "div.notes-banner-actions",
            h("button.link", { type: "button", onclick: () => this.openExternalConflictModal(ext) }, "对比差异"),
            h(
              "button.link",
              {
                type: "button",
                onclick: () => this.applyLoadedNote(ext),
              },
              "加载外部版本",
            ),
            h(
              "button.link",
              {
                type: "button",
                onclick: () => void this.forceOverwrite(ext.hash || ""),
              },
              "保留我的修改",
            ),
          ),
        ),
      );
    }

    if (this.conflicts.length > 0) {
      const first = this.conflicts[0]!;
      items.push(
        h(
          "div.notes-banner.info",
          h(
            "div.notes-banner-msg",
            icon("alert", 14),
            h("span", `发现 ${this.conflicts.length} 份同步冲突副本`),
          ),
          h(
            "div.notes-banner-actions",
            h("button.link", { type: "button", onclick: () => this.openSyncConflictModal(first) }, "打开对比"),
            h(
              "button.link",
              {
                type: "button",
                onclick: () => {
                  if (this.paperId) void run(() => LibraryService.reveal(this.paperId!, first.name));
                },
              },
              `${fileManagerName()}中显示`,
            ),
          ),
        ),
      );
    }

    clear(this.bannerHost, items);
    this.bannerHost.hidden = items.length === 0;
  }

  private async forceOverwrite(newBaseHash: string) {
    this.baseHash = newBaseHash;
    this.externalConflict = null;
    this.saver.markDirty();
    await this.saver.flush();
  }

  private renderDiffEl(left: string, right: string): HTMLElement {
    const lines = computeLineDiff(left, right);
    return h(
      "div.notes-diff",
      lines.map((l) =>
        h(
          "div.notes-diff-line",
          { class: l.kind },
          h("span.notes-diff-sign", l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "),
          h("span.notes-diff-text", l.text || " "),
        ),
      ),
    );
  }

  private openExternalConflictModal(ext: NoteData) {
    const close = modal(
      "外部修改对比",
      h(
        "div.notes-conflict-modal",
        h("p.muted.small", "红色（−）为当前编辑器中的未保存修改，绿色（+）为磁盘上的最新内容。"),
        this.renderDiffEl(this.editor.value, ext.text),
        h(
          "div.notes-conflict-actions",
          h(
            "button",
            {
              type: "button",
              onclick: () => {
                this.applyLoadedNote(ext);
                close();
              },
            },
            "采用磁盘版本（放弃本地修改）",
          ),
          h(
            "button.primary",
            {
              type: "button",
              onclick: () => {
                close();
                void this.forceOverwrite(ext.hash || "");
              },
            },
            "保留我的修改并覆盖磁盘",
          ),
        ),
      ),
      { width: 760 },
    );
  }

  private async appendConflictCopy(id: string, selected: NoteConflict): Promise<boolean> {
    const ok = await this.appendMarkdown(id, selected.text);
    if (!ok || this.paperId !== id) return false;
    const updated = await NotesService.deleteConflict(id, selected.name);
    if (this.paperId === id) {
      this.conflicts = updated.conflicts ?? [];
      this.renderBanners();
    }
    toast("已将冲突副本追加到笔记末尾并删除副本", "success", 2800);
    return true;
  }

  private openSyncConflictModal(conflict: NoteConflict) {
    const id = this.paperId;
    if (!id) return;
    let selected = conflict;
    const diffHost = h("div.notes-diff-host");
    const metaEl = h("p.muted.small");
    const redraw = () => {
      metaEl.textContent = `冲突副本：${selected.name}（${relTime(selected.modifiedAt)}）。红色（−）为当前笔记，绿色（+）为冲突副本。`;
      clear(diffHost, this.renderDiffEl(this.editor.value, selected.text));
    };
    const picker =
      this.conflicts.length > 1
        ? h(
            "select.notes-conflict-select",
            {
              onchange: (e: Event) => {
                const name = (e.currentTarget as HTMLSelectElement).value;
                const found = this.conflicts.find((c) => c.name === name);
                if (found) {
                  selected = found;
                  redraw();
                }
              },
            },
            this.conflicts.map((c) => h("option", { value: c.name }, c.name)),
          )
        : null;
    redraw();

    const close = modal(
      "同步冲突副本对比",
      h(
        "div.notes-conflict-modal",
        picker,
        metaEl,
        diffHost,
        h(
          "div.notes-conflict-actions",
          h(
            "button",
            {
              type: "button",
              onclick: () => void run(async () => {
                const updated = await NotesService.deleteConflict(id, selected.name);
                if (this.paperId === id) {
                  this.conflicts = updated.conflicts ?? [];
                  this.renderBanners();
                }
                toast("已保留当前笔记并删除冲突副本", "success", 2400);
                close();
              }),
            },
            "保留当前版本（删除副本）",
          ),
          h(
            "button",
            {
              type: "button",
              onclick: () => void run(async () => {
                if (await this.appendConflictCopy(id, selected)) close();
              }),
            },
            "追加副本到末尾",
          ),
          h(
            "button.primary",
            {
              type: "button",
              onclick: () => void run(async () => {
                if (this.paperId !== id) return;
                this.editor.value = selected.text;
                this.saver.markDirty();
                this.renderPreview();
                const ok = await this.saver.flush();
                if (!ok || this.paperId !== id) return;
                const updated = await NotesService.deleteConflict(id, selected.name);
                if (this.paperId === id) {
                  this.conflicts = updated.conflicts ?? [];
                  this.renderBanners();
                }
                toast("已采用冲突副本", "success", 2400);
                close();
              }),
            },
            "采用冲突副本",
          ),
        ),
      ),
      { width: 780 },
    );
  }

  // -------------------------------------------------------------------- menu

  private openMenu(anchor: HTMLElement) {
    const id = this.paperId;
    if (!id) return;
    const items: MenuItem[] = [
      [
        "download",
        "导出 Markdown…",
        () => void this.exportMarkdown(id),
        this.noteExists || this.editor.value.trim() ? undefined : "当前论文还没有笔记",
      ],
      [
        "folder",
        revealInFileManager(),
        () => void run(() => LibraryService.reveal(id, this.noteExists ? "notes.md" : "")),
      ],
      null,
      [
        "trash",
        "清理未使用的图片",
        () => void this.cleanUnusedImages(id),
      ],
    ];
    popupMenu(anchor, items);
  }

  private async exportMarkdown(id: string) {
    if (this.paperId === id && this.saver.dirty) {
      await this.saver.flush();
    }
    const res = await run(() => NotesService.export(id));
    if (!res || res.cancelled) return;
    const imgs = res.images.length > 0 ? `（含 ${res.images.length} 张图片）` : "";
    toast(`已导出笔记${imgs}`, "success", 4000);
  }

  private async cleanUnusedImages(id: string) {
    if (this.paperId === id && this.saver.dirty) {
      await this.saver.flush();
    }
    const removed = await run(() => NotesService.cleanUnusedImages(id));
    if (!removed) return;
    if (removed.length === 0) {
      toast("没有未使用的图片", "info", 2200);
    } else {
      toast(`已清理 ${removed.length} 张未使用的图片`, "success", 2600);
    }
  }

  // ----------------------------------------------------------------- polling

  private startPolling() {
    if (this.pollTimer !== null) return;
    this.pollTimer = setInterval(() => {
      if (!document.hidden && this.visible && this.paperId) {
        void this.checkExternal();
      }
    }, POLL_INTERVAL_MS);
  }

  private stopPolling() {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
