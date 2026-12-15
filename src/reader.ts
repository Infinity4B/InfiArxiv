// The reader: a paper's original and translation, side by side if wanted,
// with a toolbar for selected text.
import { AnnotationController } from "./annotations";
import { ANNOTATION_COLORS, ANNOTATION_COLOR_META, loadAnnotationStylePref, saveAnnotationStylePref, type AnnotationColor, type AnnotationKind } from "./annotationslogic";
import { AssistantPanel } from "./ask";
import { quickActions } from "./askflow";
import { ensureAll, ensurePDF, makingPDF, missing, remakes } from "./autopdf";
import { LibraryService, TranslatorService, type Annotation, type LibraryPaper, type Task, type Translation } from "./mygo";
import { applyAnnotationsToPDF, toBase64, type ExportPage } from "./pdfexport";
import { Overlay, TranslationDoc, extractLayout } from "./overlay";
import { renamePaper } from "./prompt";
import { PdfView, clipboardText, type SelectionInfo, type ViewState } from "./pdfview";
import { isActive, languageNames, markOpened, markRead, paperById, paperURL, settings, tasks, upsertPaper } from "./state";
import { clear, confirmDialog, errorMessage, estimateText, h, icon, iconButton, isIME, modal, run, setText, shortAuthors, toast, usageText } from "./ui";
import { LAYOUT_VERSION } from "./layout";
import { byKeyboard, handlePeekKey, menuKey, openLayer } from "./keys";
import { altKeyName, formatShortcut, revealInFileManager } from "./platform";
import { pageTurn, withShortcut, type Command } from "./shortcuts";
import { NavHistory, parsePage } from "./navigation";
import { OutlinePanel } from "./outlinepanel";
import { texNode, texPlain } from "./texmeta";
import { ZOOM_STEP } from "./zoom";
import { preparingShare, preparingText, type Preparing } from "./loading";
import { ViewStatus, type StatusAction } from "./viewstatus";
import { FindBar, type FindScope, type FindSide } from "./find";
import { memory, startMode, startPlace, type Mode } from "./viewmemory";
import { jumpTop, nextUntranslated, untranslatedTitle } from "./untranslated";
import {
  canTranslateAppendix,
  canTranslateWithAppendix,
  effectiveAppendix,
  hasUntranslatedOptional as docHasUntranslatedOptional,
  translating,
} from "./waiting";
import { night, setKeepImages, toggleNight } from "./night";
import { keepImages } from "./nightimages";
import { SplitPairing } from "./pairing";
import { SplitDivider } from "./splitdivider";
import { SplitScrollSync } from "./splitsync";
import { capturePageClientRect, startRegionSnip, type SnipResult } from "./snip";
import { SelectPress, inSight, popoverPlace, pressedView } from "./selpopover";
import { FloatBoundsStore } from "./floatbounds";
import { LinkPreviewer } from "./linkpreviewer";
import type { TabSnapshot } from "./tabs";

export class Reader {
  readonly el: HTMLElement;
  private toolbar: HTMLElement;
  /** The bar under the toolbar telling the translation is of an older
   * paragraph detection; it can be dismissed for each paper. */
  private notice: HTMLElement;
  private body: HTMLElement;
  private stage: HTMLElement;
  private bounds = new FloatBoundsStore(() => this.doc);
  private left = new PdfView(this.bounds);
  private right = new PdfView(this.bounds);
  /** The per-paper history of jumps (links, outline, page numbers). */
  private history = new NavHistory<ViewState>();
  /** The outline panel shown beside the pages when the PDF has bookmarks. */
  private outline: OutlinePanel;
  private outlineFrame = 0;
  /** The translations over each view. */
  private ovLeft = new Overlay((n) => this.left.pageDiv(n), this.left.links);
  private ovRight = new Overlay((n) => this.right.pageDiv(n), this.right.links);
  /** Zotero-style hover preview for internal PDF links (#156). */
  private linkPreview = new LinkPreviewer(this.bounds);
  /** Split view's paired paragraphs and its divider (#80). */
  private pairing = new SplitPairing([
    { el: this.left.el, pageDiv: (n) => this.left.pageDiv(n) },
    { el: this.right.el, pageDiv: (n) => this.right.pageDiv(n), translation: (id) => this.ovRight.block(id) },
  ]);
  private divider: SplitDivider;
  private splitTimer: ReturnType<typeof setTimeout> | undefined;
  private doc: TranslationDoc | null = null;
  private docKey = "";
  /** Stops following the doc's changes, for the toolbar's count of the
   * paragraphs left untranslated. */
  private offDoc: (() => void) | null = null;
  /** The toolbar's count of the paragraphs left untranslated, when it
   * shows; and the block its notice last jumped to. */
  private failedCount: HTMLElement | null = null;
  /** The toolbar's "翻译附录" button when it shows, so moreMenu only offers
   * it when the narrowest toolbar hides it (.fit5). */
  private appendixBtn: HTMLElement | null = null;
  private lastJump: number | undefined;
  private popover: HTMLElement;
  /** Takes the selection popover off the Esc layers while it shows. */
  private popoverLayer: (() => void) | null = null;
  /** The view whose selection the popover is for. */
  private popoverView: PdfView | null = null;
  /** The view whose popover a scroll hid, to show again once it stops. */
  private reshowView: PdfView | null = null;
  private reshowTimer: ReturnType<typeof setTimeout> | undefined;
  private paper: LibraryPaper | null = null;
  private mode: Mode = "original";
  /** The file the left view opened, or is opening, for the paper. The
   * right view shows the same document (see shareRight). */
  private loadedFile = "";
  /** The left view's load under way, which whatever needs the original
   * waits for rather than starting another. */
  private leftLoad: Promise<boolean> | null = null;
  /** Why the paper's PDF could not be opened; the stage shows it, with a
   * way to try again, until then. */
  private failure: string | null = null;
  /** What each view shows while its pages are not there. */
  private statusLeft = new ViewStatus();
  private statusRight = new ViewStatus();
  /** Where a view taken out of the stage was, in which document, to
   * return there. */
  private parked = new Map<PdfView, { doc: PdfView["document"]; state: ViewState }>();
  private outlineBtn: HTMLButtonElement;
  private backBtn: HTMLButtonElement;
  private forwardBtn: HTMLButtonElement;
  private pageLabel: HTMLButtonElement;
  private pageInput: HTMLInputElement;
  private pageTotal = h("span.page-total");
  private pageEdit: HTMLElement;
  private pageJump: HTMLElement;
  private editingPage = false;
  private pageLayer: (() => void) | null = null;
  private scaleLabel = h("span.scale-label", "100%");
  /** Night reading's switch (#81), with the zoom controls. */
  private nightBtn = iconButton("moon", "夜间阅读", () => toggleNight(), "night-btn");
  /** The zoom controls, which a narrow toolbar leaves to the "更多" menu. */
  private zoomGroup = h(
    "div.zoom",
    iconButton("minus", `缩小 (${formatShortcut({ mod: true, key: "-" })})`, () => this.zoom(1 / ZOOM_STEP)),
    this.scaleLabel,
    iconButton("plus", `放大 (${formatShortcut({ mod: true, key: "+" })})`, () => this.zoom(ZOOM_STEP)),
    iconButton("fit", `适合宽度 (${formatShortcut({ mod: true, key: "0" })})`, () => this.fit()),
    this.nightBtn,
  );
  /** History, page-number jump and find controls; folded at the narrowest width. */
  private navGroup: HTMLElement;
  /** The find bar under the toolbar (⌘F), and the side it searches in
   * split view: the one the user was in as it opened, or picked. */
  private find = new FindBar({
    moved: (view) => this.scrollSync.setDriver(view),
    pick: (side) => {
      this.findSide = side;
      this.find.setScope(this.findScope());
    },
  });
  private findSide: FindSide = "original";
  private openSettings: () => void;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** Saves the view the reader waits to save, at once. */
  private flushSave = () => {};
  /** The open paper's view is where the paper was left (see place): what
   * it shows from then on is the user's, and is remembered. */
  private placed = false;
  /** Coordinates split-view scrolling: same-frame wheel sync and synchronous
   * fallback for scrollbar/keyboard/jump/find (#164). */
  private scrollSync = new SplitScrollSync(this.left, this.right);
  /** A translation is being started: its paragraphs found, page by page,
   * then the task queued; the toolbar shows how far, in place of the
   * button. Null when none is. */
  private preparing: Preparing | null = null;
  /** Updates the toolbar's pill for preparing in place; null without one. */
  private preparePill: (() => void) | null = null;
  private saving = false;
  /** The open paper's paragraphs were found by an older version of the
   * detection: its translation shows, but a new one would be better. */
  private outdated = false;
  /** Counts the papers opened and closed: work begun for one paper checks
   * it before it shows or saves anything, in case another came since. */
  private session = 0;
  /** The reader is out of the window, its paper kept to return to. */
  private away = false;
  /** Layout changed while this reader was in the background (e.g. a translation
   * arrived) and needs to re-mount views when reactivated. */
  private modeLayout?: Promise<void>;
  private layoutDirty = false;
  /** Whether ⌥ peek-original is currently active on this reader. */
  private peeking = false;
  /** Deferred UI restores applied once an evicted tab reloads. */
  private restoreOutlineOpen = false;
  private restoreFind: TabSnapshot["find"] | undefined;
  private press = new SelectPress<PdfView>();
  private cleanups: (() => void)[] = [];
  private disposed = false;
  private cancelSnip: (() => void) | null = null;
  /** The toolbar's pill of the paper's active task, which its progress
   * updates in place; null when the toolbar has none. */
  private pill: { id: string; update: (t: Task) => void } | null = null;
  /** How far the toolbar is folded to fit its width (see fitToolbar). */
  private folded = 0;
  /** Called when what the reader's commands can do may have changed
   * (commandState), for the menu bar. */
  onState: () => void = () => {};
  /** Called when annotations load or mutate so NotesPanel / sidebar update. */
  onAnnotationsChanged:
    | ((
        paperId: string,
        list: Annotation[],
        event?: { kind: "create" | "update" | "delete"; item: Annotation; prev?: Annotation },
        staleIds?: ReadonlySet<string>,
      ) => void)
    | null = null;
  private annotations!: AnnotationController;
  private stylePref = loadAnnotationStylePref(globalThis.localStorage);
  private exportIncludeAnnotations = false;

  constructor(private assistant: AssistantPanel, openSettings: () => void) {
    this.openSettings = openSettings;
    this.outlineBtn = iconButton("list", "目录", () => this.toggleOutline(), "outline-btn");
    this.outlineBtn.hidden = true;
    this.outlineBtn.setAttribute("aria-pressed", "false");
    this.backBtn = iconButton("chevronLeft", withShortcut("返回", "back"), () => void this.back(), "nav-btn");
    this.forwardBtn = iconButton("chevronRight", withShortcut("前进", "forward"), () => void this.forward(), "nav-btn");
    this.backBtn.disabled = true;
    this.forwardBtn.disabled = true;
    this.pageLabel = h(
      "button.page-label",
      { type: "button", disabled: true, title: "点击跳转页码", "aria-label": "页码", onclick: () => this.startPageEdit() },
      "–",
    );
    this.pageInput = h("input.page-input", {
      type: "text",
      inputmode: "numeric",
      spellcheck: false,
      autocomplete: "off",
      "aria-label": "跳转到页码",
      oninput: () => this.pageInput.removeAttribute("aria-invalid"),
      onblur: () => this.cancelPageEdit(),
      onkeydown: (e: KeyboardEvent) => {
        if (e.key !== "Enter" || isIME(e)) return;
        e.preventDefault();
        this.commitPageEdit();
      },
    });
    this.pageEdit = h("span.page-edit", { hidden: true }, this.pageInput, this.pageTotal);
    this.pageJump = h("div.page-jump", this.pageLabel, this.pageEdit);
    this.navGroup = h(
      "div.reader-nav",
      this.backBtn,
      this.forwardBtn,
      this.pageJump,
      iconButton("search", withShortcut("查找", "find"), () => this.openFind(), "find-btn"),
    );
    this.outline = new OutlinePanel({
      goToDest: (dest) => void this.goToOutlineDest(dest),
      openUrl: (url) => void LibraryService.openExternal(url).catch(() => {}),
      onToggle: (open) => {
        this.outlineBtn.classList.toggle("active", open);
        this.outlineBtn.setAttribute("aria-pressed", String(open));
        this.onState();
      },
    });
    this.history.on(() => this.updateNavButtons());
    this.toolbar = h("div.reader-toolbar");
    this.notice = h("div.reader-notice", { hidden: true });
    this.stage = h("div.reader-stage");
    this.divider = new SplitDivider(this.stage, () => this.splitMoved());
    this.body = h("div.reader-body", this.outline.el, this.stage);
    this.popover = h("div.sel-popover", { hidden: true, onmousedown: (e: MouseEvent) => e.preventDefault() });
    this.el = h("section.reader", this.toolbar, this.find.el, this.notice, this.body, this.popover);
    this.annotations = new AnnotationController({
      left: this.left,
      right: this.right,
      ovLeft: this.ovLeft,
      ovRight: this.ovRight,
      readerEl: this.el,
      isSplit: () => this.mode === "split",
      hasTranslation: () => !!this.translation(),
      showsOriginal: (view) => view === this.left && (this.mode === "original" || this.mode === "split"),
      onShowSide: async (side) => {
        if (side === "translation" && this.mode === "original" && this.translation()) return this.setMode("split");
        else if (side === "original" && (this.mode === "translated" || this.mode === "hover")) return this.setMode("split");
        await this.modeLayout;
      },
      onChanged: (paperId, list, event, staleIds) => this.onAnnotationsChanged?.(paperId, list, event, staleIds),
    });
    this.left.el.append(this.statusLeft.el);
    this.right.el.append(this.statusRight.el);

    for (const [view, overlay] of [[this.left, this.ovLeft], [this.right, this.ovRight]] as const) {
      view.onPage = (page, total) => {
        if (view === this.primary) {
          this.updatePageLabel(page, total);
          if (!this.away) this.assistant.currentPage = page;
          this.syncOutline();
        }
        if (view === this.left) this.scheduleSave();
      };
      view.onScale = (s) => {
        this.linkPreview.dismiss();
        if (view === this.primary) this.scaleLabel.textContent = `${Math.round(s * 100)}%`;
        if (view === this.left) this.scheduleSave();
      };
      view.onPageRendered = (page, div, drawn) => {
        overlay.attach(page, div, drawn);
        this.annotations.attachPage(view, page, div);
        this.pairing.refresh();
        // The photos kept at night are copied from the canvas as drawn.
        if (drawn) keepImages(div, view.imageCoords(page), night.value.on && night.value.keepImages);
      };
      view.setStripper((page) => overlay.stripPlan(page));
      view.onPageStripped = (page, ids) => overlay.setStripped(page, ids);
      view.onLayerRendered = (page, div) => overlay.syncCovered(page, div);
      overlay.onStripChange = (pages, immediate) => view.syncStripped(pages, immediate);
      view.onStretch = (ms) => overlay.hold(ms);
      view.onUserInput = () => {
        this.other(view).cancelJump();
        this.scrollSync.setDriver(view);
      };
      view.onFloatJump = (target, pdf) => {
        if (this.mode !== "split" || this.away || this.other(view).document !== view.document) return;
        this.other(view).prepareFloatPage(target.page, pdf);
        this.scrollSync.followFloat(view, target);
      };
      view.onWheelScroll = (dx, dy) => this.scrollSync.handleWheel(view, dx, dy);
      view.onJump = (from) => {
        this.scrollSync.setDriver(view);
        this.history.push(from);
      };
      view.onHistory = (dir) => {
        if (dir === "back") this.back();
        else this.forward();
      };
      // A pinch zooms the view under the pointer; the other follows, even
      // when the zoom leaves the scroll position as it was.
      view.onUserZoom = () => this.scrollSync.followZoom(view);
      view.el.addEventListener("scroll", () => {
        if (this.away) return;
        this.scrollSync.follow(view);
        // The place within the page is remembered too.
        if (view === this.left) {
          this.scheduleSave();
          this.syncOutline();
        }
      }, { passive: true });
      // A right or control click keeps the selection that was there before
      // it; WebKit selects the word under the pointer as it opens a menu.
      let hadSelection = false;
      view.el.addEventListener("mousedown", (e) => {
        if (e.button === 2 || e.ctrlKey) hadSelection = !!view.selection();
      });
      view.el.addEventListener("contextmenu", (e) => this.contextMenu(e, view, hadSelection));
      view.el.addEventListener("mousemove", (e) => {
        if (!this.away) this.annotations.handleHover(view, e);
      });
      view.el.addEventListener("mouseleave", () => this.annotations.hideTooltip());
      view.el.addEventListener("click", (e) => {
        if (!this.away) this.annotations.handleClick(view, e);
      });
    }
    this.ovLeft.track(this.left.el);
    this.linkPreview.attach(this.left, this.ovLeft);
    this.linkPreview.attach(this.right, this.ovRight);
    // A selection made over a view's pages brings up its popover as the
    // button comes up, wherever the drag ended (selpopover.ts): taken on the
    // document, as the button may come up outside the view.
    const onPressDown = (e: MouseEvent) => {
      if (this.away || !this.el.isConnected) return;
      this.press.down(pressedView([this.left, this.right], e.target as Node), e);
    };
    const onPressUp = (e: MouseEvent) => {
      const view = this.press.up(e);
      if (view && !this.away && this.el.isConnected) setTimeout(() => {
        if (!this.away && !this.disposed) this.onSelect(view);
      }, 0);
    };
    const onPopoverDown = (e: MouseEvent) => {
      if (this.popover.hidden || this.popover.contains(e.target as Node)) return;
      // On a view's scroll bar, the press starts a scroll, which the
      // popover comes back after; anywhere else it ends the selection.
      if (e.target === this.left.el || e.target === this.right.el) this.scrolled();
      else this.hidePopover();
    };
    document.addEventListener("mousedown", onPressDown, true);
    document.addEventListener("mouseup", onPressUp, true);
    document.addEventListener("mousedown", onPopoverDown);
    this.stage.addEventListener("scroll", () => {
      if (!this.away) this.scrolled();
    }, { capture: true, passive: true });
    // Zooming; the reader's other keys are the menu bar's commands (command).
    const onZoomKey = (e: KeyboardEvent) => {
      if (!this.active) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && (e.key === "=" || e.key === "+")) (e.preventDefault(), this.zoom(ZOOM_STEP));
      else if (mod && e.key === "-") (e.preventDefault(), this.zoom(1 / ZOOM_STEP));
      else if (mod && e.key === "0") (e.preventDefault(), this.fit());
    };
    document.addEventListener("keydown", onZoomKey);
    // Holding ⌥ shows the original under the translation, except while
    // typing, where ⌥ composes characters. Losing the window or the key
    // up in another element still ends it.
    const onPeekKey = (e: KeyboardEvent) => {
      handlePeekKey(e, { active: this.active, peeking: this.peeking }, (on) => this.setPeek(on));
    };
    const onPeekBlur = () => this.setPeek(false);
    const onPeekVis = () => {
      if (document.hidden) this.setPeek(false);
    };
    document.addEventListener("keydown", onPeekKey);
    document.addEventListener("keyup", onPeekKey);
    window.addEventListener("blur", onPeekBlur);
    document.addEventListener("visibilitychange", onPeekVis);
    // The toolbar folds as the reader narrows, and unfolds as it widens.
    const toolbarObs = new ResizeObserver(() => this.fitToolbar());
    toolbarObs.observe(this.toolbar);
    // Quitting, or the window going away, keeps where the paper was left
    // without waiting out the delay.
    const onPageHide = () => this.flushSave();
    const onSaveVis = () => {
      if (document.hidden) this.flushSave();
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onSaveVis);
    const offTasks = tasks.on(() => this.tasksChanged());
    const offSettings = settings.on(() => {
      this.showWaiting();
      if (this.paper) this.renderToolbar();
    });
    const offNight = night.on(() => this.applyNight(), true);
    const offMaking = makingPDF.on(() => this.renderToolbar());
    this.cleanups.push(
      () => document.removeEventListener("mousedown", onPressDown, true),
      () => document.removeEventListener("mouseup", onPressUp, true),
      () => document.removeEventListener("mousedown", onPopoverDown),
      () => document.removeEventListener("keydown", onZoomKey),
      () => document.removeEventListener("keydown", onPeekKey),
      () => document.removeEventListener("keyup", onPeekKey),
      () => window.removeEventListener("blur", onPeekBlur),
      () => document.removeEventListener("visibilitychange", onPeekVis),
      () => toolbarObs.disconnect(),
      () => this.cancelSnip?.(),
      () => window.removeEventListener("pagehide", onPageHide),
      () => document.removeEventListener("visibilitychange", onSaveVis),
      offTasks,
      offSettings,
      offNight,
      offMaking,
    );
  }

  private setPeek(on: boolean) {
    if (this.peeking === on) return;
    this.peeking = on;
    if (on) this.linkPreview.dismiss();
    this.el.classList.toggle("peek-original", on);
    this.left.setPeeking(on);
    this.right.setPeeking(on);
  }

  /** applyNight draws the pages, the translations over them and the
   * toolbar's switch as night reading is now (night.ts): the pages'
   * canvases inverted (.night in style.css), their photos, if the user
   * wants, laid over them in their colours, and the translations set on
   * the same dark. */
  private applyNight() {
    const { on, keepImages: keep } = night.value;
    this.stage.classList.toggle("night", on);
    this.ovLeft.setNight(on);
    this.ovRight.setNight(on);
    for (const view of [this.left, this.right]) for (const { page, div } of view.pageDivs()) keepImages(div, view.imageCoords(page), on && keep);
    const b = this.nightBtn;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
    b.title = on ? "关闭夜间阅读" : "夜间阅读";
  }

  /** scheduleSave remembers how the open paper is shown, once the user
   * has stayed a moment: its mode and the left view's zoom and place,
   * here, and its page with the paper in the library, which syncs it. A
   * view not yet put back where the paper was left (place) shows nothing
   * to keep. */
  private scheduleSave() {
    const p = this.paper;
    if (!p || !this.placed || this.away || !this.left.document) return;
    const id = p.id;
    const session = this.session;
    clearTimeout(this.saveTimer);
    const save = () => {
      clearTimeout(this.saveTimer);
      this.flushSave = () => {};
      // Another paper came since (reset flushes first), or this one was
      // deleted meanwhile: nothing to keep.
      if (session !== this.session || !paperById(id)) return;
      this.keepView(id);
    };
    this.flushSave = save;
    this.saveTimer = setTimeout(save, 1500);
  }

  /** keepView remembers how the paper is shown now. The page is the
   * paper's whose document the view shows: a load superseded by another
   * never reaches the view (see PdfView.load). */
  private keepView(id: string) {
    const v = this.left;
    if (!v.document) return;
    // Out of the window, the view has lost its scroll position: its place
    // is the one it was parked with.
    const parked = this.parked.get(v);
    const state = !this.away && v.el.isConnected ? v.viewState : parked?.doc === v.document ? parked.state : null;
    if (!state) return;
    memory.remember(id, { mode: this.mode, ...state });
    // The library keeps the same page, the one at the view's top edge: a
    // different one there tells the paper was read on elsewhere since
    // (see startPlace).
    const page = state.page;
    const known = paperById(id);
    const pages = v.document.numPages;
    if (!known || (known.lastPage === page && known.pages === pages)) return;
    if (this.paper?.id === id) {
      this.paper.lastPage = page;
      this.paper.pages = pages;
    }
    void LibraryService.opened(id, page, pages).catch(() => {});
    markRead(id, page, pages);
  }

  /** place puts the view back where the paper was left (startPlace),
   * once its pages are laid out, then lets the reader remember where it
   * goes from there. Away, the view takes the place as it comes back. */
  private async place(p: LibraryPaper, view: PdfView, to: ReturnType<typeof startPlace>) {
    const session = this.session;
    const doc = view.document;
    if (!doc) return;
    // Until the pages are laid out, at the page the view opened at, the
    // view is at none: nothing to keep.
    await view.ready;
    if (session !== this.session || view.document !== doc) return;
    if (to) {
      if (this.away) this.parked.set(view, { doc, state: to });
      else await view.restore(to);
    }
    if (session === this.session && this.paper?.id === p.id) this.placed = true;
  }

  private get primary(): PdfView {
    return this.left;
  }

  private other(view: PdfView): PdfView {
    return view === this.left ? this.right : this.left;
  }

  /** syncView makes one view show what the other shows: scale, page, and
   * the place in the page across and down. */
  private async syncView(from: PdfView) {
    if (!from.isReady) await from.ready;
    await this.other(from).setViewState(from.viewState);
  }

  private translation(p = this.paper): Translation | undefined {
    if (!p?.translations.length) return undefined;
    const target = settings.value?.translation.targetLanguage;
    return p.translations.find((t) => t.language === target) ?? p.translations[p.translations.length - 1];
  }

  async open(p: LibraryPaper, snapshot?: TabSnapshot) {
    const switching = this.paper?.id !== p.id;
    const wasAway = this.away;
    this.away = false;
    this.el.hidden = false;
    this.linkPreview.setActive(true);
    if (switching) {
      this.reset();
      this.paper = p;
      void this.annotations.setPaper(p.id);
      if (snapshot?.splitRatio !== undefined) this.divider.setRatio(snapshot.splitRatio, false);
      this.restoreOutlineOpen = !!snapshot?.outlineOpen;
      this.restoreFind = snapshot?.find;
      // The paper shows as it was left: its mode, if its translation is
      // still there; otherwise as the original (see layout).
      this.mode = startMode(memory.view(p.id)?.mode, memory.lastMode, !!this.translation(p));
      const session = this.session;
      await this.closeViews();
      if (session !== this.session) return;
      void LibraryService.opened(p.id, 0, 0);
      markOpened(p.id);
    } else {
      this.paper = p;
      if (wasAway) {
        this.outline.resume(this.outlineBtn);
        this.find.resume();
        this.annotations.resume();
        this.restoreParkedViews();
        const needsLayout = this.layoutDirty || this.left.el.parentNode !== this.stage;
        if (!needsLayout) {
          // Restore scroll positions in place without reloading or remounting.
          const split = this.mode === "split" && !this.failure;
          this.scrollSync.setActive(split);
          this.pairing.setOn(split);
          this.assistant.currentPage = this.primary.page;
          this.assistant.currentView = this.mode === "translated" ? "translated" : "original";
          document.title = texPlain(p.title) || APP_TITLE;
          this.fitToolbar();
          this.onState();
          return;
        }
        this.layoutDirty = false;
      }
    }
    // Finished translations without their PDF, e.g. from before PDFs were
    // made on their own, get it in the background.
    ensureAll(p);
    this.renderToolbar();
    void this.checkLayout(p);
    await this.layout();
  }

  private restoreParkedViews() {
    for (const v of [this.left, this.right]) {
      const parked = this.parked.get(v);
      if (!parked) continue;
      this.parked.delete(v);
      if (parked.doc && parked.doc === v.document && v.el.parentNode === this.stage) {
        void v.restore(parked.state);
      }
    }
  }

  /** checkLayout finds whether the paper's paragraphs are of the current
   * version, to suggest translating again when they are not. */
  private async checkLayout(p: LibraryPaper) {
    const current = await TranslatorService.hasLayout(p.id).catch(() => true);
    if (this.paper?.id !== p.id) return;
    const outdated = !current && p.translations.length > 0;
    if (outdated === this.outdated) return;
    this.outdated = outdated;
    this.renderToolbar();
  }

  /** refresh is called when the paper changed, e.g. a translation finished. */
  async refresh(p: LibraryPaper) {
    if (this.paper?.id !== p.id) return;
    const before = this.translation();
    this.paper = p;
    const after = this.translation();
    if (after && (!before || before.createdAt !== after.createdAt)) {
      // A new translation appears as it starts, and fills in.
      this.docKey = "";
      if (this.mode === "original") this.mode = "split";
    } else if (after && before?.partial && !after.partial) {
      // The translated PDF is made and kept with the paper. That it is
      // done is told wherever the user is (main.ts, taskChanged).
      ensureAll(p);
    }
    // A run of the same translation ended (补译 or 继续翻译): which
    // paragraphs it left untranslated is known now.
    if (after && before && before.createdAt === after.createdAt && (before.partial !== after.partial || before.review !== after.review)) {
      void this.doc
        ?.sync()
        .then(() => {
          if (this.paper?.id === p.id) {
            this.showWaiting();
            this.renderToolbar();
          }
        })
        .catch(() => {});
    }
    this.renderToolbar();
    void this.checkLayout(p);
    await this.layout();
  }

  private setDoc(doc: TranslationDoc | null) {
    this.offDoc?.();
    this.offDoc = null;
    this.doc?.dispose();
    this.doc = doc;
    this.lastJump = undefined;
    this.ovLeft.setDoc(doc);
    this.ovRight.setDoc(doc);
    this.pairing.setDoc(doc);
    this.annotations.setDoc(doc);
    if (doc)
      this.offDoc = doc.on(() => {
        this.showFailedCount();
        this.pairing.refresh();
      });
    this.showFailedCount();
    this.find.setScope(this.findScope());
    if (this.paper) {
      this.showWaiting();
      if (this.hasUntranslatedOptional() || this.canTranslateAppendix() || doc?.appendix) this.renderToolbar();
    }
  }

  /** showFailedCount updates the toolbar's count of the paragraphs left
   * untranslated, in place, as the doc loads or a segment arrives: "3 段未翻译",
   * folded to "3" (.tb-label); before the doc says how many, "部分段落未翻译". */
  private showFailedCount() {
    const el = this.failedCount;
    if (!el) return;
    const n = this.doc?.failed.size ?? 0;
    const key = String(n);
    if (el.dataset.count === key) return;
    el.dataset.count = key;
    el.replaceChildren(...(n ? [String(n), h("span.tb-label", " 段未翻译")] : [h("span.tb-label", "部分段落未翻译")]));
    if (el.isConnected) this.fitToolbar();
  }

  /** jumpToUntranslated scrolls to the next paragraph the translation left
   * in the original (nextUntranslated), going round after the last, and
   * makes its mark flash. From the original alone, the translation shows
   * over it, as the marks are drawn on that. */
  private jumpToUntranslated() {
    const doc = this.doc;
    const id = doc ? nextUntranslated(doc.failed, doc.blocks, { page: this.left.page, last: this.lastJump }) : undefined;
    if (!doc || id === undefined) {
      toast("这份译文中没有找到未翻译的段落，可以试试“补译”或重新翻译", "info");
      return;
    }
    this.lastJump = id;
    if (this.mode === "original") this.setMode("translated");
    const b = doc.blocks[id]!;
    const page = doc.pages[b.page - 1];
    if (this.left.document) this.history.push(this.left.viewState);
    // The left view leads; in split view the right one follows it.
    this.scrollSync.setDriver(this.left);
    void this.left.setViewState(
      { ...this.left.viewState, page: b.page, top: jumpTop(b.y, page?.h ?? 0), x: page?.w ? (b.x + b.w / 2) / page.w : 0.5 },
      false,
    );
    this.ovLeft.flash(id);
    this.ovRight.flash(id);
  }

  /** openFind shows the find bar, or goes back to it, with the text the
   * user selected, if it is short, to find: in split view, on the side it
   * was selected in, or else the one the user was in. */
  private openFind() {
    if (!this.paper) return;
    const sel = this.left.selection() ?? this.right.selection();
    const text = sel && sel.text.length <= 120 && !sel.text.includes("\n") ? sel.text : undefined;
    if (this.mode === "split") {
      if (text !== undefined) this.findSide = sel!.translated ? "translation" : "original";
      else if (this.scrollSync.driver) this.findSide = this.scrollSync.driver === this.right ? "translation" : "original";
    }
    this.find.open(this.findScope(), text);
  }

  /** findScope is what the find bar searches as the paper shows now: the
   * translation in "translated" mode, and in split view the side picked;
   * else the original, which the page shows. */
  private findScope(): FindScope | null {
    if (!this.paper || this.failure) return null;
    const split = this.mode === "split";
    if (split ? this.findSide === "original" : this.mode !== "translated") return { side: "original", view: this.left, switchable: split };
    const [view, overlay] = split ? [this.right, this.ovRight] : [this.left, this.ovLeft];
    return { side: "translation", view, overlay, doc: this.doc, switchable: split };
  }

  /** ensureDoc loads the translation of the open paper. */
  private async ensureDoc(tr: Translation | undefined) {
    const p = this.paper;
    const session = this.session;
    if (!p || !tr) {
      if (this.doc) this.setDoc(null);
      this.docKey = "";
      return;
    }
    const key = `${p.id}\n${tr!.language}`;
    if (this.docKey === key && this.doc) return;
    this.docKey = key;
    try {
      const doc = await TranslationDoc.load(p.id, tr!.language);
      if (this.docKey === key && session === this.session) this.setDoc(doc);
      else doc.dispose();
    } catch (err) {
      if (session !== this.session) return;
      this.docKey = "";
      toast(errorMessage(err), "error", 6000);
    }
  }

  private async layout() {
    const p = this.paper;
    if (!p) return;
    const session = this.session;
    const current = () => session === this.session;
    const tr = this.translation();
    if (this.mode !== "original" && !tr) this.mode = "original";
    // The left view shows the original, under the translation in
    // "translated" and "hover"; the right one the translated original in
    // "split". A PDF that could not be opened leaves the left view alone,
    // to say why across the stage.
    const showRight = this.mode === "split" && !this.failure;
    if (this.away) {
      this.layoutDirty = true;
    } else {
      this.mountViews(showRight);
    }
    // Until the original is open, the right view says it is coming.
    const rightWaits = showRight && (!this.left.document || this.right.document !== this.left.document);
    const rightSeq = rightWaits ? this.statusRight.loading("正在准备并排视图…") : 0;
    if (!this.away) this.assistant.currentView = this.mode === "translated" ? "translated" : "original";
    this.scrollSync.setDriver(null);

    await this.ensureDoc(tr);
    if (!current()) return;
    // A translation under way may yet translate what is left: the marks
    // show once it is done.
    this.ovLeft.setMarks(!!tr && !tr.partial);
    this.ovRight.setMarks(!!tr && !tr.partial);
    this.showWaiting();
    this.ovLeft.setHover(this.mode === "hover");
    this.ovLeft.setVisible(!!tr && (this.mode === "translated" || this.mode === "hover"));
    this.ovRight.setVisible(!!tr && this.mode === "split");
    this.annotations.refreshAll();

    if (this.away) {
      this.statusRight.done(rightSeq);
      return;
    }

    const opened = await this.openLeft(p);
    if (!current()) return;
    if (!opened) {
      this.statusRight.done(rightSeq);
      if (this.failure) this.mountViews(false);
      return;
    }
    if (this.mode === "split") {
      if (rightWaits) await this.shareRight(rightSeq);
      if (!current()) return;
      if (!this.away) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        if (!current()) return;
        if (!this.away && this.mode === "split") await this.syncView(this.left);
        if (!current()) return;
      }
    }
    // Left split meanwhile, the right view says nothing more.
    this.statusRight.done(rightSeq);
    const v = this.primary;
    this.updatePageLabel(v.page, v.pages);
    this.scaleLabel.textContent = `${Math.round(v.scale * 100)}%`;
    this.find.setScope(this.findScope());
    if (this.restoreFind?.open) {
      const rf = this.restoreFind;
      this.restoreFind = undefined;
      this.findSide = rf.side;
      this.find.open(this.findScope(), rf.query);
    } else {
      this.restoreFind = undefined;
    }
  }

  /** mountViews puts the left view in the stage, and the right one beside
   * it if it shows. */
  private mountViews(showRight: boolean) {
    this.mount(showRight ? [this.left, this.right] : [this.left]);
    this.stage.classList.toggle("split", showRight);
    this.scrollSync.setActive(showRight);
  }

  /** mount puts the views to show in the stage, in order, and takes out
   * the others. A view already in place is left alone: an element taken
   * out of the document loses its scroll position, and pdf.js, seeing no
   * scroll, would not draw the pages then in view. A view put back returns
   * to where it was when it was taken out. */
  private mount(views: PdfView[]) {
    // Away, every view waits out of the stage, to return to its place.
    if (this.away) views = [];
    for (const v of [this.left, this.right]) {
      if (views.includes(v) || v.el.parentNode !== this.stage) continue;
      this.parked.set(v, { doc: v.document, state: v.viewState });
      v.el.remove();
    }
    let prev: HTMLElement | null = null;
    for (const v of views) {
      if (v.el.parentNode !== this.stage) {
        if (prev) prev.after(v.el);
        else this.stage.prepend(v.el);
        const parked = this.parked.get(v);
        this.parked.delete(v);
        if (parked?.doc && parked.doc === v.document) void v.restore(parked.state);
        // A document opened while the view was out starts at its first
        // place: the page it opened at, the width fitted.
        else if (v.document) void v.ready.then(() => v.restore({ scale: v.scale, fit: v.fitsWidth, page: v.page, top: 0, x: 0.5 }));
      }
      prev = v.el;
    }
    // In split view, the divider between the two, and the paragraphs paired.
    const split = views.length === 2;
    if (split && this.divider.el.previousElementSibling !== this.left.el) this.left.el.after(this.divider.el);
    else if (!split) this.divider.el.remove();
    this.pairing.setOn(split);
  }

  /** splitMoved puts the translation back beside the original once the
   * divider rests and both views have fitted their new widths: each keeps
   * its own place as it fits, which may drift from the other's. */
  private splitMoved() {
    clearTimeout(this.splitTimer);
    this.splitTimer = setTimeout(() => {
      if (this.mode === "split" && !this.away && this.right.document) void this.syncView(this.scrollSync.driver ?? this.left);
    }, SPLIT_SETTLE_MS);
  }

  /** openLeft opens the paper's PDF in the left view, unless it is open
   * or on its way, and tells whether it is open. A PDF that could not be
   * opened is tried again only when retry asks, as the user does. */
  private openLeft(p: LibraryPaper, retry = false): Promise<boolean> {
    if (this.loadedFile === p.file) {
      if (this.leftLoad) return this.leftLoad;
      if (this.left.document) return Promise.resolve(true);
      if (this.failure && !retry) return Promise.resolve(false);
    }
    this.loadedFile = p.file;
    const load = this.load(p).finally(() => {
      if (this.leftLoad === load) this.leftLoad = null;
    });
    this.leftLoad = load;
    return load;
  }

  /** load opens the paper's PDF in the left view, showing, if it takes a
   * moment, how far it is, and, if it fails, why, in place of the pages. */
  private async load(p: LibraryPaper): Promise<boolean> {
    const session = this.session;
    const view = this.left;
    // The right view lets go of the document the left one is replacing,
    // before it is destroyed.
    if (view.document && this.right.document === view.document) void this.right.close();
    // Tried again, from the stage or the translate button, the paper shows
    // as it would have: in split view, the right view comes back.
    const retried = !!this.failure;
    this.failure = null;
    const seq = this.statusLeft.loading();
    // The paper opens where it was left, zoomed as it was.
    const to = startPlace(memory.view(p.id), p.lastPage);
    try {
      const doc = await view.load(paperURL(p.id, p.file), to?.page ?? p.lastPage ?? 1, (pr) => this.statusLeft.progress(seq, pr));
      // Null: a close, or another load, came after this one, and shows
      // what it is about itself.
      if (!doc || session !== this.session) return false;
    } catch (err) {
      if (session !== this.session) return false;
      this.failure = errorMessage(err);
      this.statusLeft.failed(seq, "无法打开这篇论文", this.failure, this.failureActions(p));
      return false;
    }
    this.statusLeft.done(seq);
    // Put back before the right view, in split view, takes its place.
    await this.place(p, view, to);
    if (session !== this.session) return false;
    if (view.document) void this.loadOutline(view.document, session);
    this.keepText(p, view, "original");
    // The page count is noted once known, for the library's progress.
    const pages = view.document?.numPages ?? 0;
    if (pages > 0 && paperById(p.id)?.pages !== pages) {
      if (this.paper?.id === p.id) this.paper.pages = pages;
      void LibraryService.opened(p.id, 0, pages).catch(() => {});
      markRead(p.id, 0, pages);
    }
    if (retried) void this.layout();
    return true;
  }

  /** failureActions are what the stage offers when the paper's PDF could
   * not be opened. Its toast is not repeated: the stage says why. */
  private failureActions(p: LibraryPaper): StatusAction[] {
    const session = this.session;
    return [
      {
        label: "重试",
        icon: "refresh",
        primary: true,
        run: () => {
          if (session === this.session) void this.openLeft(p, true);
        },
      },
      { label: revealInFileManager(), icon: "folder", run: () => void run(() => LibraryService.reveal(p.id, "")) },
      { label: "从文献库删除", icon: "trash", danger: true, run: () => void run(() => LibraryService.delete(p.id)) },
    ];
  }

  /** shareRight shows the left view's document in the right one: the same
   * PDF, read and parsed once. */
  private async shareRight(seq: number) {
    const doc = this.left.document;
    if (!doc) return this.statusRight.done(seq);
    if (this.right.document !== doc) await this.right.share(doc);
    this.statusRight.done(seq);
  }

  /** closeViews lets go of both views' documents: the right one first,
   * as it shows the left one's, which closing the left destroys. */
  private async closeViews() {
    const right = this.right.close();
    await Promise.all([right, this.left.close()]);
  }

  /** keepText keeps the page texts for the assistant's context, once the
   * reader is idle: reading every page takes a while, and nothing else
   * waits for it. */
  private keepText(p: LibraryPaper, view: PdfView, kind: string) {
    const session = this.session;
    const doc = view.document;
    const stale = () => session !== this.session || view.document !== doc;
    whenIdle(async () => {
      if (stale() || (await LibraryService.hasText(p.id, kind).catch(() => true)) || stale()) return;
      const pages = await view.extractText(stale).catch(() => []);
      if (pages.length && !stale()) await LibraryService.saveText(p.id, kind, pages).catch(() => {});
    });
  }

  private setMode(m: Mode) {
    if (this.mode === m) return;
    this.linkPreview.dismiss();
    this.mode = m;
    // Papers not yet read here open in the mode last chosen.
    memory.lastMode = m;
    this.scheduleSave();
    this.renderToolbar();
    // The left view stays in the stage, where it is (see mount).
    this.modeLayout = this.layout();
    return this.modeLayout;
  }

  /** zoom zooms both views by a step about their centres: the pages are
   * stretched at once and drawn once the steps stop (PdfView.zoomTo). */
  private zoom(f: number) {
    // Both views take one scale, even if they had different ones.
    const scale = this.primary.scale * f;
    this.left.zoomTo(scale);
    this.right.zoomTo(scale);
  }
  private fit() {
    this.left.fitWidth();
    this.right.fitWidth();
  }

  private activeTask() {
    return tasks.value.find((t) => t.paperId === this.paper?.id && isActive(t));
  }

  /** tasksChanged draws the toolbar again when the paper's task starts or
   * ends; its progress only updates the pill. */
  private tasksChanged() {
    this.showWaiting();
    const task = this.activeTask();
    if (task && task.id === this.pill?.id) return this.pill.update(task);
    if (!task && !this.pill) return;
    this.renderToolbar();
  }

  private activeTaskFor(tr = this.translation()) {
    const id = this.paper?.id;
    if (!id) return undefined;
    return tasks.value.find((t) => t.paperId === id && (!tr || t.target === tr.language) && isActive(t));
  }

  private effectiveAppendix(tr = this.translation()): boolean {
    return effectiveAppendix({
      globalAppendix: !!settings.value?.translation.appendix,
      docAppendix: this.doc?.appendix,
      taskAppendix: this.activeTaskFor(tr)?.appendix,
    });
  }

  private canTranslateAppendix(tr = this.translation()): boolean {
    return canTranslateAppendix({
      hasTranslation: !!tr,
      outdated: this.outdated,
      globalAppendix: !!settings.value?.translation.appendix,
      references: !!settings.value?.translation.references,
      doc: this.doc,
      taskAppendix: this.activeTaskFor(tr)?.appendix,
    });
  }

  private appendixButton(tr = this.translation()): HTMLElement | null {
    if (!this.canTranslateAppendix(tr)) return null;
    this.appendixBtn = this.withEstimate(
      h(
        "button.appendix-btn",
        {
          title: "只翻译这篇论文的附录，保留已有译文",
          "aria-label": "翻译附录",
          onclick: () => void this.translate({ appendix: true }),
        },
        icon("languages", 14),
        h("span.tb-label", "翻译附录"),
      ),
      true,
      true,
    );
    return this.appendixBtn;
  }

  /** hasUntranslatedOptional reports whether the open translation left out
   * references or appendix blocks that the current settings or this paper's
   * selection ask to translate, so the toolbar can offer 补译 without redoing
   * existing work. */
  private hasUntranslatedOptional(): boolean {
    return docHasUntranslatedOptional({
      outdated: this.outdated,
      references: !!settings.value?.translation.references,
      appendix: this.effectiveAppendix(),
      doc: this.doc,
    });
  }

  /** showWaiting shows placeholders on the paragraphs still to be
   * translated while the translation shown is being made, and takes them
   * away once its task ends (waiting.ts). */
  private showWaiting() {
    const p = this.paper;
    const tr = this.translation();
    const on = !!p && !!this.doc && translating(p.id, tr, tasks.value);
    const wait = on
      ? { references: !!settings.value?.translation.references, appendix: this.effectiveAppendix(tr) }
      : null;
    this.ovLeft.setWaiting(wait);
    this.ovRight.setWaiting(wait);
  }

  /** taskPill shows a task's progress, with a button to cancel it. */
  private taskPill(task: Task): HTMLElement {
    const bar = h("div.task-pill-bar");
    const text = h("span.task-pill-text");
    const usage = h("span.task-pill-usage");
    const el = h("div.task-pill", bar, h("span.spinner"), text, usage, iconButton("x", "取消翻译", () => void run(() => TranslatorService.cancel(task.id))));
    const update = (t: Task) => {
      setText(el, "title", [t.message, usageText(t.usage), estimateText(t.estimate, true)].filter(Boolean).join("\n"));
      const width = `${Math.max(t.percent, 0)}%`;
      if (bar.style.width !== width) bar.style.width = width;
      setText(text, "textContent", t.message || "翻译中");
      const u = usageText(t.usage, true);
      setText(usage, "textContent", u);
      if (usage.hidden !== !u) usage.hidden = !u;
    };
    update(task);
    this.pill = { id: task.id, update };
    return el;
  }

  /** prepareBox shows that a translation is being started: the pages
   * whose paragraphs are found so far, then that it is being queued. */
  private prepareBox(): HTMLElement {
    const bar = h("div.task-pill-bar");
    const text = h("span.task-pill-text");
    const el = h("div.task-pill.preparing", { role: "status" }, bar, h("span.spinner"), text);
    const update = () => {
      const p = this.preparing;
      if (!p) return;
      const width = `${Math.round(preparingShare(p) * 100)}%`;
      if (bar.style.width !== width) bar.style.width = width;
      setText(text, "textContent", preparingText(p));
      setText(el, "title", "正在分析论文的段落，完成后加入翻译队列");
    };
    update();
    this.preparePill = update;
    return el;
  }

  /** setPreparing tells how far a translation being started is. */
  private setPreparing(p: Preparing | null) {
    const was = this.preparing;
    this.preparing = p;
    if (p && was && this.preparePill) this.preparePill();
    else this.renderToolbar();
  }

  private renderToolbar() {
    const p = this.paper;
    this.pill = null;
    this.failedCount = null;
    this.appendixBtn = null;
    this.renderNotice();
    if (!this.away) document.title = p ? texPlain(p.title) || APP_TITLE : APP_TITLE;
    if (!p) {
      clear(this.toolbar);
      return this.onState();
    }
    const tr = this.translation(p);
    const task = this.activeTask();
    const seg = (m: Mode, label: string, ic: string, enabled = true, hint = "") =>
      h(
        "button.seg",
        {
          class: this.mode === m ? "active" : "",
          disabled: !enabled,
          title: hint ? `${withShortcut(label, MODE_COMMANDS[m])}：${hint}` : withShortcut(label, MODE_COMMANDS[m]),
          "aria-label": label,
          onclick: () => this.setMode(m),
        },
        icon(ic, 14),
        h("span.tb-label", label),
      );
    const target = settings.value?.translation.targetLanguage ?? "zh-Hans";
    const targetName = languageNames[target] ?? target;

    // A narrow toolbar hides the labels (.tb-label) and the usage
    // (.tb-extra), see fitToolbar; the buttons keep their icon and tooltip.
    let translateArea: HTMLElement | null;
    this.preparePill = null;
    if (task) {
      translateArea = this.taskPill(task);
    } else if (this.preparing) {
      translateArea = this.prepareBox();
    } else if (!tr) {
      translateArea = this.withEstimate(
        h(
          "button.primary",
          { title: withShortcut(`翻译为${targetName}`, "translate"), onclick: () => void this.translate() },
          icon("languages", 15),
          h("span.tb-label", `翻译为${targetName}`),
          h("span.tb-short", "翻译"),
        ),
        false,
      );
    } else if (tr.partial) {
      // A translation of older paragraphs cannot go on: the notice offers to
      // translate again, as the "更多" menu does once it is dismissed.
      translateArea = this.outdated
        ? null
        : h(
            "div.row-tight.tb-actions",
            this.withEstimate(
              h(
                "button",
                { title: withShortcut("继续翻译", "translate"), onclick: () => void this.translate({ resume: true }) },
                icon("refresh", 14),
                h("span.tb-label", "继续翻译"),
              ),
              true,
            ),
            this.appendixButton(tr),
          );
    } else {
      const usage = usageText(tr.usage, true);
      translateArea = h(
        "div.row-tight.tb-actions",
        usage ? h("span.muted.small.usage-chip.tb-extra", { title: `翻译用量：${usageText(tr.usage)}` }, usage) : null,
        tr.review ? this.reviewNote(tr) : null,
        tr.review || this.hasUntranslatedOptional()
          ? this.withEstimate(
              h(
                "button",
                {
                  title: tr.review
                    ? `${withShortcut("补译", "translate")}：${tr.message}。只翻译缺少的段落。`
                    : `${withShortcut("补译", "translate")}：只翻译尚未翻译的段落，保留已有译文。`,
                  onclick: () => void this.translate({ resume: true }),
                },
                icon("refresh", 14),
                h("span.tb-label", "补译"),
              ),
              true,
            )
          : null,
        this.appendixButton(tr),
        makingPDF.value.has(p.id) && missing(tr)
          ? h("span.muted.small.row-tight.making-pdf", { title: "正在生成译文 PDF，生成后保存在文库文件夹中这篇论文的目录里" }, h("span.spinner"), h("span.tb-label", "正在生成译文 PDF"))
          : null,
        h("button", { title: "导出译文 PDF 或对照版 PDF", "aria-label": "导出 PDF", onclick: (e: MouseEvent) => this.exportMenu(e) }, icon("download", 14), h("span.tb-label", "导出 PDF")),
      );
    }

    this.showFailedCount();
    const peekHint = `按住 ${altKeyName()} 键可临时查看原文`;
    clear(
      this.toolbar,
      this.outlineBtn,
      h(
        "div.reader-title",
        h("div.title-text", { title: texPlain(p.title) }, texNode(p.title)),
        h("div.title-sub", [p.arxivId ? `arXiv:${p.arxivId}${p.version ?? ""}` : "本地 PDF", shortAuthors(p.authors)].filter(Boolean).join(" · ")),
      ),
      h(
        "div.segmented",
        seg("original", "原文", "file"),
        seg("translated", "译文", "languages", !!tr, peekHint),
        seg("split", "并排", "columns", !!tr),
        seg("hover", "悬浮", "pointer", !!tr, "鼠标停在段落上时显示译文，按下鼠标可划选原文"),
      ),
      this.zoomGroup,
      this.navGroup,
      h("div.spacer"),
      translateArea,
      iconButton("more", "更多", (e) => this.moreMenu(e)),
    );
    this.fitToolbar();
    this.onState();
  }

  /** withEstimate adds to a translate button's tooltip what translating is
   * predicted to take (TranslatorService.estimate), once the paper's
   * paragraphs are found: all of it, or with resume what is left, optionally
   * including the appendix. */
  private withEstimate(btn: HTMLElement, resume: boolean, appendix = false): HTMLElement {
    const id = this.paper?.id;
    if (id) {
      void TranslatorService.estimate(id, resume, appendix)
        .then((e) => {
          const note = estimateText(e);
          if (note && this.paper?.id === id) btn.title = `${btn.title}\n${note}`;
        })
        .catch(() => {});
    }
    return btn;
  }

  /** reviewNote is the toolbar's notice of the paragraphs a translation
   * left in the original: how many, and a click jumps to the next. Folded
   * (.fit1), it keeps its count; at the last level (.fit5) it goes, and
   * the "更多" menu offers the jump. */
  private reviewNote(tr: Translation): HTMLElement {
    this.failedCount = h("span.review-count");
    return h(
      "button.review-note",
      { title: untranslatedTitle(tr.message), "aria-label": "跳到下一处未翻译的段落", onclick: () => this.jumpToUntranslated() },
      h("span.review-icon", { "aria-hidden": "true" }, "⚠"),
      this.failedCount,
    );
  }

  /** fitToolbar folds the toolbar as little as it can while all of it
   * fits and the title, if cut short, keeps some room: each level of .fit1
   * to .fit5 (style.css) gives up more, the buttons' labels first, then the
   * usage, the modes' labels and the zoom controls, which the "更多" menu
   * then offers. It runs as the toolbar is drawn or resized, not as a task
   * goes on: the progress pill only shrinks. */
  private fitToolbar() {
    const tb = this.toolbar;
    if (!tb.isConnected || !tb.clientWidth || !this.paper) return;
    const title = tb.querySelector<HTMLElement>(".title-text");
    const cramped = () =>
      tb.scrollWidth > tb.clientWidth ||
      (!!title && title.scrollWidth > title.clientWidth && title.clientWidth < TITLE_ROOM[this.folded]!);
    this.setFit(0);
    while (this.folded < FIT_LEVELS && cramped()) this.setFit(this.folded + 1);
    if (this.editingPage && getComputedStyle(this.navGroup).display === "none") this.cancelPageEdit();
  }

  private setFit(level: number) {
    if (level === this.folded) return;
    this.folded = level;
    for (let i = 1; i <= FIT_LEVELS; i++) this.toolbar.classList.toggle(`fit${i}`, i <= level);
  }

  /** renderNotice shows, unless dismissed for the paper, that its
   * translation was made from paragraphs an older detection found. */
  private renderNotice() {
    const p = this.paper;
    const show = !!p && this.outdated && !layoutNoticeDismissed(p.id);
    if (!show) {
      if (!this.notice.hidden) (this.notice.hidden = true, clear(this.notice));
      return;
    }
    const why = "段落识别已经改进（表格、跨页段落、粗体和段首引导句等），这份译文是按旧的段落划分翻译的，重新翻译后才能用上这些改进。";
    clear(
      this.notice,
      icon("alert", 14),
      h("span.reader-notice-text", { title: why }, h("b", "译文基于旧版段落识别。"), h("span.reader-notice-why", why)),
      h("button", { disabled: !!this.preparing, onclick: () => void this.translate({ again: true }) }, icon("refresh", 14), "重新翻译"),
      iconButton("x", "不再提示（仅这篇论文；“更多”菜单中仍可重新翻译）", () => {
        dismissLayoutNotice(p.id);
        this.renderNotice();
      }),
    );
    this.notice.hidden = false;
  }

  private moreMenu(e: MouseEvent) {
    const p = this.paper!;
    const tr = this.translation(p);
    const items: MenuItem[] = [];
    // A narrow toolbar folds navigation and zoom controls here.
    const foldedNav = getComputedStyle(this.navGroup).display === "none";
    const foldedOutline = this.hasOutline && getComputedStyle(this.outlineBtn).display === "none";
    const foldedZoom = getComputedStyle(this.zoomGroup).display === "none";
    if (foldedOutline) {
      items.push(["list", this.outline.isOpen ? "隐藏目录" : "显示目录", () => this.toggleOutline()]);
    }
    if (foldedNav) {
      items.push(
        ["chevronLeft", withShortcut("返回", "back"), () => void this.back(), this.canBack ? undefined : "没有可返回的位置"],
        ["chevronRight", withShortcut("前进", "forward"), () => void this.forward(), this.canForward ? undefined : "没有可前进的位置"],
        ["file", "跳转页码…", () => this.promptGoToPage(), this.left.pages ? undefined : "文档尚未打开"],
        ["search", withShortcut("查找…", "find"), () => this.openFind()],
      );
    }
    if (foldedZoom) {
      if (foldedOutline || foldedNav) items.push(null);
      items.push(
        ["minus", `缩小 (${formatShortcut({ mod: true, key: "-" })})`, () => this.zoom(1 / ZOOM_STEP)],
        ["plus", `放大 (${formatShortcut({ mod: true, key: "+" })})`, () => this.zoom(ZOOM_STEP)],
        ["fit", `适合宽度 (${formatShortcut({ mod: true, key: "0" })})`, () => this.fit()],
      );
    }
    if (foldedOutline || foldedNav || foldedZoom) items.push(null);
    // Night reading, and, while it is on, whether photos keep their colours.
    const { on: nightOn, keepImages: keep } = night.value;
    items.push(["moon", nightOn ? "关闭夜间阅读" : "夜间阅读", () => toggleNight()]);
    if (nightOn) items.push(["image", keep ? "图片随页面反色" : "图片保持原色", () => setKeepImages(!keep)]);
    items.push(null);
    // ... and its notice of untranslated paragraphs.
    const note = this.failedCount?.parentElement;
    if (note?.isConnected && getComputedStyle(note).display === "none") {
      items.push(["alert", "跳到下一处未翻译的段落", () => this.jumpToUntranslated()], null);
    }
    if (p.absUrl) items.push(["external", "在 arXiv 打开", () => void LibraryService.openExternal(p.absUrl!)]);
    items.push(["folder", revealInFileManager(), () => void run(() => LibraryService.reveal(p.id, ""))]);
    const active = !!this.activeTask();
    if (tr) {
      items.push(null);
      const foldedAppendix = !!this.appendixBtn?.isConnected && getComputedStyle(this.appendixBtn).display === "none";
      if (this.canTranslateAppendix(tr) && !active && foldedAppendix) {
        items.push(["languages", "翻译附录", () => void this.translate({ appendix: true }), this.preparing ? "正在准备翻译" : undefined]);
      }
      items.push(["refresh", "重新翻译", () => void this.translate({ again: true }), this.preparing ? "正在准备翻译" : undefined]);
    } else if (canTranslateWithAppendix({ hasTranslation: false, globalAppendix: !!settings.value?.translation.appendix, hasActiveTask: active })) {
      items.push(null, ["languages", "翻译全文（含附录）", () => void this.translate({ appendix: true }), this.preparing ? "正在准备翻译" : undefined]);
    }
    items.push(
      null,
      ["edit", "重命名…", () => void this.rename(p)],
      ["star", p.starred ? "取消星标" : "加星标", () => void this.setStarred(p, !p.starred)],
      null,
      ["trash", "从文献库删除", () => void run(() => LibraryService.delete(p.id)), undefined, true],
    );
    popupMenu(e.currentTarget as HTMLElement, items);
  }

  /** rename asks for the paper's new title and shows it at once. */
  private async rename(p: LibraryPaper) {
    const updated = await renamePaper(p);
    if (updated && this.paper?.id === updated.id) {
      this.paper = updated;
      this.renderToolbar();
    }
  }

  /** setStarred stars or unstars the paper and shows the change at once,
   * in the library and in this menu, without waiting for paper:changed. */
  private async setStarred(p: LibraryPaper, starred: boolean) {
    const updated = await run(() => LibraryService.setStarred(p.id, starred));
    if (!updated) return;
    upsertPaper(updated);
    if (this.paper?.id === updated.id) this.paper = updated;
  }

  /** exportMenu is the one place for the paper's PDFs: export the
   * translated or bilingual PDF, or show the one kept with the paper. */
  private exportMenu(e: MouseEvent) {
    const p = this.paper;
    const tr = this.translation();
    if (!p || !tr) return;
    const items: MenuItem[] = [
      ["file", "导出译文 PDF（保留版式）…", () => void this.saveAs(false)],
      ["book", "导出对照版 PDF（原文页、译文页交替）…", () => void this.saveAs(true)],
      null,
      {
        custom: () => {
          const cb = h("input", {
            type: "checkbox",
            checked: this.exportIncludeAnnotations,
            onchange: () => {
              this.exportIncludeAnnotations = cb.checked;
            },
          });
          return h("label.menu-check", cb, h("span", "包含原文划线"));
        },
      },
    ];
    if (tr.file || tr.bilingual) items.push(null);
    if (tr.file) items.push(["folder", revealInFileManager("译文 PDF"), () => void run(() => LibraryService.reveal(p.id, tr.file!))]);
    if (tr.bilingual) items.push(["folder", revealInFileManager("对照版 PDF"), () => void run(() => LibraryService.reveal(p.id, tr.bilingual!))]);
    popupMenu(e.currentTarget as HTMLElement, items);
  }

  /** saveAs copies the translated or bilingual PDF kept with the paper to
   * where the user picks, making it first if it is not there yet. */
  private async saveAs(bilingual: boolean) {
    const p = this.paper;
    const tr = this.translation();
    if (!p || !tr || tr.partial || this.saving) return;
    const paperId = p.id;
    const doc = this.left.document;
    const origAnns = bilingual && this.exportIncludeAnnotations
      ? this.annotations.annotations.filter((a) => !a.deleted && a.side === "original" && a.rects?.length)
      : [];
    this.saving = true;
    const note = missing(tr, bilingual) || remakes(tr) ? toast("正在生成 PDF…", "info", 60000) : () => {};
    try {
      const paper = await ensurePDF(p.id, tr.language, { bilingual, urgent: true });
      if (this.paper?.id !== paperId || this.left.document !== doc) throw new Error("阅读器已切换");
      note();
      const t = paper?.translations.find((x) => x.language === tr.language);
      const file = bilingual ? t?.bilingual : t?.file;
      if (!paper || !file) throw new Error("译文尚未完成");
      const suffix = bilingual ? "对照版" : languageNames[tr.language] ?? tr.language;
      const outName = `${p.arxivId ? p.arxivId + " " : ""}${texPlain(p.title)}（${suffix}）`;
      if (origAnns.length > 0 && doc) {
        const resp = await fetch(paperURL(p.id, file));
        if (!resp.ok) throw new Error(`读取 PDF 失败（HTTP ${resp.status}）`);
        const raw = new Uint8Array(await resp.arrayBuffer());
        if (this.paper?.id !== paperId || this.left.document !== doc) throw new Error("阅读器已切换");
        const pages: Pick<ExportPage, "transform">[] = [];
        for (let i = 1; i <= doc.numPages; i++) {
          const pg = await doc.getPage(i);
          pages.push({ transform: pg.getViewport({ scale: 1 }).transform });
          pg.cleanup();
        }
        const annotated = await applyAnnotationsToPDF(
          raw,
          pages,
          origAnns.map((a) => ({
            id: a.id,
            kind: a.kind,
            color: a.color,
            side: a.side,
            page: a.page,
            rects: a.rects as [number, number, number, number][],
            text: a.text,
            comment: a.comment,
          })),
          bilingual,
        );
        await LibraryService.saveBytesAs(toBase64(annotated), outName);
      } else {
        await LibraryService.saveAs(p.id, file, outName);
      }
    } catch (err) {
      note();
      toast(`导出失败：${errorMessage(err)}`, "error", 8000);
    } finally {
      this.saving = false;
    }
  }

  /** translate queues a translation of the open paper; resume keeps the
   * paragraphs an interrupted translation already has, and appendix forces
   * translating the appendix while keeping any existing translations. */
  private async translate(opts: { again?: boolean; resume?: boolean; appendix?: boolean } = {}) {
    const { again = false, resume = false, appendix = false } = opts;
    const p = this.paper;
    if (!p) return;
    const s = settings.value;
    if (!s?.translation.providerId || !s.translation.model) {
      toast("请先设置翻译使用的服务和模型", "info");
      this.openSettings();
      return;
    }
    if (again && !(await confirmDialog("重新翻译", "将使用当前设置重新翻译整篇论文，并替换已有译文。", "重新翻译"))) return;
    // One at a time: the toolbar shows the one under way, until its task
    // takes its place.
    if (this.preparing || this.paper?.id !== p.id) return;
    const session = this.session;
    this.setPreparing({ stage: "start", done: 0, total: 0 });
    try {
      if (!(await this.ensureLayout(p))) return;
      if (session === this.session) this.setPreparing({ stage: "queue", done: 0, total: 0 });
      // From the page the reader shows, then on round to the beginning:
      // what the user reads is translated first.
      const page = session === this.session && this.left.document ? this.left.page : 0;
      if (appendix) {
        const hadTranslation = !!this.translation(p);
        const t = await run(() => TranslatorService.translateAppendix(p.id, page));
        if (!hadTranslation && t) toast(["已加入翻译队列", estimateText(t.estimate)].filter(Boolean).join("，"));
        return;
      }
      // Only what the translation lacks, even with its task no longer
      // listed (TranslatorService.resume).
      if (resume) {
        await run(() => TranslatorService.resume(p.id, page));
        return;
      }
      const t = await run(() => TranslatorService.start(p.id, page));
      if (t) toast(["已加入翻译队列", estimateText(t.estimate)].filter(Boolean).join("，"));
    } finally {
      if (session === this.session) this.setPreparing(null);
    }
  }

  /** ensureLayout finds the paper's paragraphs, which are translated,
   * telling the toolbar how many pages it has read. */
  private async ensureLayout(p: LibraryPaper): Promise<boolean> {
    const session = this.session;
    if (await TranslatorService.hasLayout(p.id).catch(() => false)) return true;
    // Another paper opened meanwhile: this one's PDF is not to be opened
    // in its place.
    if (session !== this.session) return false;
    this.setPreparing({ stage: "analyze", done: 0, total: this.left.pages });
    try {
      // The PDF still opening is waited for; one that failed is tried
      // again, and says why in the stage if it fails again.
      if (!(await this.openLeft(p, true))) return false;
      const doc = this.left.document;
      if (!doc || session !== this.session) return false;
      const layout = await extractLayout(doc, (done, total) => {
        if (session === this.session) this.setPreparing({ stage: "analyze", done, total });
      });
      if (layout.version !== LAYOUT_VERSION) return false;
      return (await run(() => TranslatorService.saveLayout(p.id, layout))) !== undefined;
    } catch (err) {
      // A paper closed meanwhile took its document, and the error, along.
      if (session === this.session) toast(`无法分析 PDF 段落：${errorMessage(err)}`, "error");
      return false;
    }
  }

  private onSelect(view: PdfView) {
    const info = view.selection();
    if (!info || !this.paper) return;
    this.showPopover(view, info);
  }

  /** contextMenu offers to sync the two views, and, over a selection,
   * what the selection's toolbar offers. */
  private contextMenu(e: MouseEvent, view: PdfView, hadSelection: boolean) {
    if (!this.paper || !view.document) return;
    e.preventDefault();
    this.hidePopover();
    const info = hadSelection ? view.selection() : null;
    // The word WebKit selected for its own menu is not the user's.
    if (!info && view.selection()) window.getSelection()?.removeAllRanges();
    const items: MenuItem[] = [];
    if (info) {
      const sel = selectionContext(info);
      items.push(["copy", "复制", () => void copySelection(info)]);
      items.push(null);
      for (const a of quickActions) items.push([a.icon, a.label, () => this.assistant.askAbout(sel, a)]);
      items.push(["message", "提问…", () => this.assistant.askAbout(sel)]);
      items.push(null);
    }
    const off = this.mode === "split" ? undefined : "仅在并排模式下可用";
    items.push(["columns", "同步位置和缩放到另一侧", () => void this.syncView(view), off]);
    popupMenu({ x: e.clientX, y: e.clientY }, items);
  }

  private hidePopover() {
    this.popover.hidden = true;
    this.popoverLayer?.();
    this.popoverLayer = null;
    this.popoverView = null;
    this.reshowView = null;
    clearTimeout(this.reshowTimer);
  }

  /** scrolled hides the popover as the view scrolls, and, once it has
   * stayed still a moment, shows it again over the selection, if that is
   * still there and in sight. */
  private scrolled() {
    this.annotations.hideTooltip();
    const view = this.popoverView ?? this.reshowView;
    if (!view) return;
    if (this.popoverView) this.hidePopover();
    this.reshowView = view;
    clearTimeout(this.reshowTimer);
    this.reshowTimer = setTimeout(() => {
      this.reshowView = null;
      if (!this.paper || this.away) return;
      const info = view.selection();
      if (info && inSight(info.rect, view.el.getBoundingClientRect())) this.showPopover(view, info);
    }, 250);
  }

  private showPopover(view: PdfView, info: SelectionInfo) {
    const sel = selectionContext(info);
    const anchor = this.annotations.captureSelection(view, info);

    const placePopoverBox = () => {
      const size = { w: this.popover.offsetWidth, h: this.popover.offsetHeight };
      const { x, y } = popoverPlace(info.rect, this.el.getBoundingClientRect(), size);
      this.popover.style.left = `${x}px`;
      this.popover.style.top = `${y}px`;
    };

    const doHighlight = (color: AnnotationColor, kind: AnnotationKind) => {
      if (!anchor) return;
      this.stylePref = { color, kind: kind === "underline" ? "underline" : "highlight" };
      saveAnnotationStylePref(globalThis.localStorage, this.stylePref);
      this.hidePopover();
      window.getSelection()?.removeAllRanges();
      void this.annotations.createFromAnchor(anchor, { color, kind });
    };

    const hlBtns: HTMLElement[] = [];
    if (anchor) {
      const palette = h("div.sel-palette", { hidden: true });
      const styleToggle = h("button.ann-style-btn", {
        type: "button",
        title: "切换高亮或下划线样式",
        onclick: () => {
          this.stylePref = {
            ...this.stylePref,
            kind: this.stylePref.kind === "underline" ? "highlight" : "underline",
          };
          saveAnnotationStylePref(globalThis.localStorage, this.stylePref);
          syncStyleUI();
        },
      });
      const colorDot = h("span.sel-hl-dot");
      const mainBtn = h(
        "button.sel-hl-btn",
        {
          type: "button",
          title: "使用上次样式划线",
          onclick: () => doHighlight(this.stylePref.color, this.stylePref.kind),
        },
        colorDot,
        "划线",
      );
      const expandBtn = h(
        "button.sel-hl-more",
        {
          type: "button",
          title: "选择颜色与下划线样式",
          "aria-expanded": "false",
          onclick: () => {
            const next = !palette.hidden;
            palette.hidden = next;
            expandBtn.setAttribute("aria-expanded", String(!next));
            placePopoverBox();
          },
        },
        icon("chevronDown", 12),
      );
      const syncStyleUI = () => {
        colorDot.style.background = ANNOTATION_COLOR_META[this.stylePref.color].swatch;
        colorDot.classList.toggle("underline", this.stylePref.kind === "underline");
        styleToggle.textContent = this.stylePref.kind === "underline" ? "下划线" : "高亮";
        styleToggle.classList.toggle("active", this.stylePref.kind === "underline");
      };
      syncStyleUI();
      palette.replaceChildren(
        h(
          "div.ann-swatches",
          ANNOTATION_COLORS.map((c) =>
            h("button.ann-swatch", {
              type: "button",
              class: c === this.stylePref.color ? "active" : "",
              title: ANNOTATION_COLOR_META[c].label,
              style: `--sw: ${ANNOTATION_COLOR_META[c].swatch}`,
              onclick: () => doHighlight(c, this.stylePref.kind),
            }),
          ),
        ),
        styleToggle,
      );
      const noteBtn = h(
        "button",
        {
          type: "button",
          onclick: () => {
            this.hidePopover();
            window.getSelection()?.removeAllRanges();
            this.annotations.openCommentComposer(anchor, this.stylePref.color, "note");
          },
        },
        icon("highlighter", 14),
        "批注…",
      );
      hlBtns.push(
        h("div.sel-hl-group", mainBtn, expandBtn),
        noteBtn,
        h("span.sep"),
        palette,
      );
    }

    const paletteEl = hlBtns.length ? hlBtns.pop()! : null;
    clear(
      this.popover,
      h(
        "div.sel-popover-row",
        ...hlBtns,
        quickActions.map((a) =>
          h("button", { onclick: () => (this.hidePopover(), this.assistant.askAbout(sel, a)) }, icon(a.icon, 14), a.label),
        ),
        h("span.sep"),
        h("button.primary-lite", { onclick: () => (this.hidePopover(), this.assistant.askAbout(sel)) }, icon("message", 14), "提问…"),
        iconButton("copy", "复制", () => {
          this.hidePopover();
          void copySelection(info);
        }),
      ),
      paletteEl,
    );
    this.popover.hidden = false;
    this.popoverView = view;
    this.popoverLayer ??= openLayer(this.popover, () => this.hidePopover());
    placePopoverBox();
  }

  /** sync refreshes the open paper after a library change. */
  sync() {
    if (!this.paper) return;
    const p = paperById(this.paper.id);
    if (p) void this.refresh(p);
  }

  /** Whether there is a place in this paper's history to go back or forward to. */
  get canBack(): boolean {
    return this.history.canBack;
  }

  get canForward(): boolean {
    return this.history.canForward;
  }

  /** Whether the open paper has a PDF outline (bookmarks). */
  get hasOutline(): boolean {
    return this.outline.hasEntries;
  }

  /** back returns to where the last jump (link, outline or page number) left from. */
  back(): boolean {
    return this.stepHistory("back");
  }

  /** forward goes on again to where back came from. */
  forward(): boolean {
    return this.stepHistory("forward");
  }

  /** Whether the reader shows a paper, with no dialog over it: its
   * commands apply. */
  get active(): boolean {
    return !!this.paper && !this.away && this.el.isConnected && !document.querySelector(".overlay");
  }

  /** commandState says which of the menu bar's commands (shortcuts.ts)
   * the reader can carry out now, and which of its items are checked:
   * none unless it is active. */
  commandState(): { enabled: Command[]; checked: Command[] } {
    const p = this.paper;
    if (!p || !this.active) return { enabled: [], checked: [] };
    const tr = !!this.translation(p);
    const doc = !!this.left.document;
    const enabled: Command[] = ["viewOriginal", "find", "findNext", "findPrevious"];
    if (tr) enabled.push("viewTranslated", "viewSplit", "viewHover");
    if (doc) enabled.push("previousPage", "nextPage");
    if (doc && this.left.pages) enabled.push("goToPage");
    if (this.history.canBack) enabled.push("back");
    if (this.history.canForward) enabled.push("forward");
    if (this.hasOutline) enabled.push("outline");
    if (this.translateCommand()) enabled.push("translate");
    const checked: Command[] = [MODE_COMMANDS[this.mode]];
    if (this.outline.isOpen) checked.push("outline");
    return { enabled, checked };
  }

  /** command carries out a command of the menu bar, or its shortcut, if
   * it applies now (commandState), and reports whether it did. target is
   * where a key went: the page keys turn the pages only from the reader,
   * or with nothing focused, not from the assistant beside it. */
  command(c: Command, target: EventTarget | null = null): boolean {
    if (!this.commandState().enabled.includes(c)) return false;
    switch (c) {
      case "viewOriginal":
      case "viewTranslated":
      case "viewSplit":
      case "viewHover":
        this.setMode((Object.keys(MODE_COMMANDS) as Mode[]).find((m) => MODE_COMMANDS[m] === c)!);
        return true;
      case "find":
        this.openFind();
        return true;
      case "findNext":
      case "findPrevious":
        this.find.again(c === "findNext" ? 1 : -1, this.findScope());
        return true;
      case "back":
        return this.back();
      case "forward":
        return this.forward();
      case "previousPage":
      case "nextPage":
        if (target instanceof Node && target !== document.body && !this.el.contains(target)) return false;
        return this.turnPage(c === "nextPage" ? 1 : -1);
      case "goToPage":
        this.jumpToPage();
        return true;
      case "outline":
        this.toggleOutline();
        return true;
      case "translate":
        this.translateCommand()?.();
        return true;
      default:
        return false;
    }
  }

  /** translateCommand is what the toolbar's translate button does now:
   * translate, go on with an interrupted translation, or fill in what one
   * left out; null when there is nothing to do or one is under way. */
  private translateCommand(): (() => void) | null {
    const p = this.paper;
    if (!p || this.activeTask() || this.preparing) return null;
    const tr = this.translation(p);
    if (!tr) return () => void this.translate();
    if (tr.partial) return () => void this.translate({ again: this.outdated, resume: !this.outdated });
    if (tr.review || this.hasUntranslatedOptional()) return () => void this.translate({ resume: true });
    return null;
  }

  /** turnPage goes to the top of the next page (dir 1) or back a page
   * (-1, see pageTurn) in the view the user is in; in split view the other
   * follows. It is not a jump: the history keeps nothing. */
  private turnPage(dir: 1 | -1): boolean {
    const view = this.mode === "split" && this.scrollSync.driver === this.right && this.right.document ? this.right : this.left;
    if (!view.document) return false;
    const { page, top } = view.viewState;
    const to = pageTurn(page, top, view.pages, dir);
    if (to === undefined) return false;
    this.scrollSync.setDriver(view);
    view.page = to;
    return true;
  }

  /** startCapture enters interactive region-snip mode on the visible PDF stage. */
  startCapture(): Promise<SnipResult | null> {
    if (!this.paper || !this.left.document) return Promise.resolve(null);
    this.cancelSnip?.();
    const paperId = this.paper.id;
    const { promise, cancel } = startRegionSnip({
      paperId,
      stage: this.stage,
      getDoc: () => this.left.document,
      isTranslatedPage: (pageEl) => {
        if (this.mode === "translated") return true;
        if (this.mode === "split") return this.right.el.contains(pageEl);
        return false;
      },
    });
    this.cancelSnip = cancel;
    return promise.finally(() => {
      if (this.cancelSnip === cancel) this.cancelSnip = null;
    });
  }

  /** capturePageRect captures a specific client rect on pageNum without manual dragging
   * (used by tests and programmatic tooling). */
  async capturePageRect(
    pageNum: number,
    frac: { x0: number; y0: number; x1: number; y1: number },
    side: "left" | "right" = "left",
  ): Promise<SnipResult> {
    if (!this.paper || !this.left.document) throw new Error("论文尚未加载");
    const container = side === "right" && this.mode === "split" ? this.right.el : this.left.el;
    const pageEl = container.querySelector<HTMLElement>(`.page[data-page-number="${pageNum}"]`);
    if (!pageEl) throw new Error(`第 ${pageNum} 页未渲染`);
    const pr = pageEl.getBoundingClientRect();
    return capturePageClientRect(
      {
        paperId: this.paper.id,
        stage: this.stage,
        getDoc: () => this.left.document,
        isTranslatedPage: (el) => this.mode === "translated" || (this.mode === "split" && this.right.el.contains(el)),
      },
      pageEl,
      {
        left: pr.left + frac.x0 * pr.width,
        top: pr.top + frac.y0 * pr.height,
        right: pr.left + frac.x1 * pr.width,
        bottom: pr.top + frac.y1 * pr.height,
      },
    );
  }

  /** goToPage jumps to page n (1-based), pushing the current view state onto
   * the navigation history, and syncing the translation view in split mode. */
  goToPage(n: number): boolean {
    if (!this.paper || !this.left.document) return false;
    const total = this.left.pages;
    if (!Number.isInteger(n) || n < 1 || n > total) return false;
    const cur = this.left.viewState;
    if (cur.page === n && cur.top < 0.01) return true;
    this.scrollSync.setDriver(this.left);
    this.left.goToPage(n);
    if (this.mode === "split" && this.right.document) void this.syncView(this.left);
    this.syncOutline();
    return true;
  }

  /** jumpToPage focuses the toolbar's page-number input, or opens a dialog
   * when the toolbar is folded at a narrow width. */
  jumpToPage() {
    if (!this.paper || !this.left.pages) return;
    if (getComputedStyle(this.navGroup).display === "none") this.promptGoToPage();
    else this.startPageEdit();
  }

  /** toggleOutline opens or closes the outline panel when the paper has one. */
  toggleOutline(show?: boolean) {
    if (!this.hasOutline) return;
    const here = this.left.document ? this.left.placeAt(48) : null;
    if (show === true) this.outline.open(here, this.outlineBtn);
    else if (show === false) this.outline.close();
    else this.outline.toggle(here, this.outlineBtn);
  }

  private updateNavButtons() {
    this.backBtn.disabled = !this.history.canBack;
    this.forwardBtn.disabled = !this.history.canForward;
    this.onState();
  }

  private stepHistory(dir: "back" | "forward"): boolean {
    if (!this.paper || !this.left.document) return false;
    const src = this.mode === "split" && this.scrollSync.driver === this.right && this.right.document ? this.right : this.left;
    const to = dir === "back" ? this.history.back(src.viewState) : this.history.forward(src.viewState);
    if (!to) return false;
    this.goToState(to);
    return true;
  }

  private goToState(to: ViewState) {
    this.scrollSync.reset();
    void this.left.setViewState(to, false).then(() => this.syncOutline());
    if (this.mode === "split" && this.right.document) void this.right.setViewState(to, false);
  }

  private async goToOutlineDest(dest: string | unknown[]) {
    if (!this.paper || !this.left.document) return;
    this.scrollSync.setDriver(this.left);
    const centered = await this.left.goToDest(dest);
    if (!centered && this.mode === "split" && this.right.document) void this.syncView(this.left);
    this.syncOutline();
  }

  private async loadOutline(doc: NonNullable<PdfView["document"]>, session: number) {
    const entries = await this.left.outline();
    if (session !== this.session || this.left.document !== doc) return;
    this.outline.setEntries(entries);
    this.outlineBtn.hidden = entries.length === 0;
    if (entries.length) {
      if (this.restoreOutlineOpen) {
        this.restoreOutlineOpen = false;
        this.outline.open(this.left.document ? this.left.placeAt(48) : null);
        if (this.away) this.outline.suspend();
      }
      this.fitToolbar();
    } else {
      this.restoreOutlineOpen = false;
    }
    this.onState();
  }

  private syncOutline() {
    if (!this.outline.isOpen || !this.left.document || this.outlineFrame) return;
    this.outlineFrame = requestAnimationFrame(() => {
      this.outlineFrame = 0;
      if (this.outline.isOpen && this.left.document) this.outline.highlight(this.left.placeAt(48));
    });
  }

  private updatePageLabel(page: number, total: number) {
    if (total > 0) {
      this.pageLabel.textContent = `${page} / ${total}`;
      this.pageLabel.disabled = false;
      this.pageLabel.setAttribute("aria-label", `第 ${page} 页，共 ${total} 页，点击跳转页码`);
      this.pageTotal.textContent = `/ ${total}`;
    } else {
      this.pageLabel.textContent = "–";
      this.pageLabel.disabled = true;
      this.pageLabel.setAttribute("aria-label", "页码");
      this.pageTotal.textContent = "";
    }
    this.onState();
  }

  private startPageEdit() {
    if (!this.paper || !this.left.pages || this.editingPage) return;
    this.editingPage = true;
    this.pageLabel.hidden = true;
    this.pageEdit.hidden = false;
    this.pageInput.value = String(this.primary.page);
    this.pageInput.removeAttribute("aria-invalid");
    this.pageLayer = openLayer(this.pageEdit, () => this.cancelPageEdit(), this.pageLabel);
    this.pageInput.focus();
    this.pageInput.select();
  }

  private cancelPageEdit() {
    if (!this.editingPage) return;
    this.editingPage = false;
    this.pageEdit.hidden = true;
    this.pageLabel.hidden = false;
    this.pageInput.removeAttribute("aria-invalid");
    const off = this.pageLayer;
    this.pageLayer = null;
    off?.();
  }

  private commitPageEdit() {
    if (!this.editingPage) return;
    const raw = this.pageInput.value.trim();
    if (!raw) {
      this.cancelPageEdit();
      return;
    }
    const total = this.left.pages;
    const n = parsePage(raw, total);
    if (n === null) {
      this.pageInput.setAttribute("aria-invalid", "true");
      this.pageInput.select();
      toast(`请输入 1–${total} 之间的页码`, "info", 2200);
      return;
    }
    this.cancelPageEdit();
    this.goToPage(n);
  }

  private promptGoToPage() {
    const total = this.left.pages;
    if (!this.paper || !total) return;
    const input = h("input", {
      type: "text",
      inputmode: "numeric",
      spellcheck: false,
      autocomplete: "off",
      autofocus: true,
      value: String(this.primary.page),
      "aria-label": `页码（1–${total}）`,
    });
    const hint = h("p.field-hint", `共 ${total} 页，输入 1–${total} 之间的页码`);
    const submit = () => {
      const n = parsePage(input.value, total);
      if (n === null) {
        input.setAttribute("aria-invalid", "true");
        input.focus();
        input.select();
        return;
      }
      close();
      this.goToPage(n);
    };
    input.addEventListener("input", () => input.removeAttribute("aria-invalid"));
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || isIME(e)) return;
      e.preventDefault();
      submit();
    });
    const close = modal(
      "跳转页码",
      h(
        "div.confirm",
        h("div.field", input, hint),
        h("div.actions", h("button", { onclick: () => close() }, "取消"), h("button.primary", { onclick: submit }, "跳转")),
      ),
      { width: 340 },
    );
    input.select();
  }

  /** hide moves the reader to the background (for switching tabs), keeping its
   * document, canvases, find bar, outline, and scroll positions intact while
   * suspending Esc layers, CSS highlights, and global interactions. */
  hide() {
    if (this.away) return;
    this.cancelSnip?.();
    // Persist the current place while the views are still laid out.
    this.flushSave();
    if (this.paper && this.placed) this.keepView(this.paper.id);
    for (const v of [this.left, this.right]) {
      if (v.document && v.el.isConnected) this.parked.set(v, { doc: v.document, state: v.viewState });
    }
    this.away = true;
    this.el.hidden = true;
    this.setPeek(false);
    this.press.reset();
    this.linkPreview.setActive(false);
    this.hidePopover();
    this.cancelPageEdit();
    this.ovLeft.closeMagnifier();
    this.ovRight.closeMagnifier();
    this.outline.suspend();
    this.find.suspend();
    this.annotations.suspend();
    this.scrollSync.setActive(false);
    this.pairing.setOn(false);
  }

  /** snapshot captures lightweight UI state to restore after LRU eviction. */
  snapshot(): TabSnapshot {
    return {
      splitRatio: this.divider.ratio,
      outlineOpen: this.outline.isOpen,
      find: this.find.isOpen ? { open: true, query: this.find.currentQuery, side: this.findSide } : undefined,
    };
  }

  /** showPage scrolls the reader to the top of page n of paper id, if
   * that is the paper shown; in split view the translation follows. */
  showPage(id: string, n: number) {
    if (this.away || this.paper?.id !== id) return;
    this.goToPage(n);
  }

  /** showAnnotation scrolls to an annotation on paper id and flashes its highlight. */
  showAnnotation(id: string, annotationId: string, fallbackPage?: number) {
    if (this.away || this.paper?.id !== id) return;
    void this.annotations.jumpAndFlash(annotationId, fallbackPage);
  }

  /** reloadAnnotations reloads annotations from disk (e.g. after WebDAV sync). */
  reloadAnnotations() {
    void this.annotations.reload();
  }

  /** The open paper, kept while the reader is hidden. */
  get paperId(): string | null {
    return this.paper?.id ?? null;
  }

  /** Current reading mode (for diagnostics/tests). */
  get currentMode(): Mode {
    return this.mode;
  }

  /** Current page number (for diagnostics/tests). */
  get currentPage(): number {
    return this.primary.page;
  }

  /** Current zoom scale (for diagnostics/tests). */
  get currentScale(): number {
    return this.primary.scale;
  }

  /** reset forgets the open paper: whatever is still on its way for it is
   * dropped as it arrives. */
  private reset() {
    // The paper going keeps the page it was left at.
    this.flushSave();
    if (this.paper && this.placed) this.keepView(this.paper.id);
    this.linkPreview.clearCache();
    this.session++;
    this.cancelPageEdit();
    this.outline.setEntries([]);
    this.outlineBtn.hidden = true;
    cancelAnimationFrame(this.outlineFrame);
    this.outlineFrame = 0;
    this.history.clear();
    this.scrollSync.reset();
    this.updatePageLabel(0, 0);
    this.find.close();
    this.placed = false;
    this.layoutDirty = false;
    this.restoreOutlineOpen = false;
    this.restoreFind = undefined;
    this.paper = null;
    this.loadedFile = "";
    this.leftLoad = null;
    this.failure = null;
    this.preparing = null;
    this.statusLeft.clear();
    this.statusRight.clear();
    this.mode = "original";
    this.outdated = false;
    this.setDoc(null);
    void this.annotations.setPaper(null);
    this.docKey = "";
    this.parked.clear();
  }

  async close() {
    this.reset();
    this.renderToolbar();
    await this.closeViews();
  }

  /** dispose permanently releases the reader's PDF document, canvases, overlays,
   * timers, observers, and global listeners (used on tab close or LRU eviction). */
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.setPeek(false);
    this.press.reset();
    this.hidePopover();
    this.ovLeft.onStripChange = null;
    this.ovRight.onStripChange = null;
    this.reset();
    clearTimeout(this.splitTimer);
    clearTimeout(this.saveTimer);
    clearTimeout(this.reshowTimer);
    this.find.dispose();
    this.outline.dispose();
    this.linkPreview.dispose();
    this.annotations.dispose();
    this.pairing.dispose();
    this.ovLeft.dispose();
    this.ovRight.dispose();
    for (const fn of this.cleanups) fn();
    this.cleanups = [];
    this.el.remove();
    const right = this.right.dispose();
    await Promise.all([right, this.left.dispose()]);
  }
}

/** How long after the divider rests the views are synced again: after a
 * run of resizes settles in PdfView (150 ms). */
const SPLIT_SETTLE_MS = 300;

/** whenIdle runs work once the page has a moment to spare, or soon
 * anyway; WebKit may lack requestIdleCallback. */
function whenIdle(fn: () => void) {
  const ric = (window as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(fn, { timeout: 3000 });
  else setTimeout(fn, 800);
}

/** copySelection puts a selection's text on the clipboard, saying so, or
 * saying why it could not. */
async function copySelection(info: SelectionInfo) {
  try {
    await navigator.clipboard.writeText(clipboardText(info.text, info.translated));
    toast("已复制", "success", 1500);
  } catch (err) {
    toast(`复制失败：${errorMessage(err)}`, "error", 6000);
  }
}

/** The levels the reader's toolbar folds by (fitToolbar). */
const FIT_LEVELS = 5;
/** The room a title cut short keeps at each level before the next. */
const TITLE_ROOM = [200, 160, 140, 120, 96];

/** The window's title when no paper is open. */
const APP_TITLE = "InfiArxiv";

/** The menu bar's commands of the reader's modes (shortcuts.ts). */
const MODE_COMMANDS = { original: "viewOriginal", translated: "viewTranslated", split: "viewSplit", hover: "viewHover" } as const satisfies Record<Mode, Command>;

/** The outdated-layout notice is dismissed for a paper until the paragraph
 * detection changes again: the key keeps the version it was dismissed at. */
const noticeKey = (id: string) => `layoutNoticeDismissed:${id}`;
function layoutNoticeDismissed(id: string): boolean {
  try {
    return localStorage.getItem(noticeKey(id)) === String(LAYOUT_VERSION);
  } catch {
    return false;
  }
}
function dismissLayoutNotice(id: string) {
  try {
    localStorage.setItem(noticeKey(id), String(LAYOUT_VERSION));
  } catch {}
}

/** selectionContext is what the assistant is asked about a selection. */
function selectionContext(info: SelectionInfo) {
  const view: "original" | "translated" = info.translated ? "translated" : "original";
  return { text: info.text, page: info.page, view, before: info.before, after: info.after };
}

/** A menu item: icon, label, action, and, if it is disabled, why, and
 * whether it destroys something, as deleting, drawn in the danger colour;
 * { custom } embeds an interactive control; null separates groups. */
export type MenuItem =
  | [icon: string, label: string, action: () => void, disabled?: string, danger?: boolean]
  | { custom: (close: () => void) => HTMLElement }
  | null;

/** popupMenu opens a menu under an element, or at a point in the window. */
export function popupMenu(at: HTMLElement | { x: number; y: number }, items: MenuItem[]) {
  // Esc closes the menu and gives focus back to what opened it.
  const opener = at instanceof HTMLElement ? at : (document.activeElement as HTMLElement | null);
  const buttons: HTMLButtonElement[] = [];
  let close = () => {};
  const menu = h(
    "div.menu",
    { role: "menu" },
    items.map((item) => {
      if (!item) return h("div.menu-sep", { role: "separator" });
      if (!Array.isArray(item)) return item.custom(() => close());
      const [ic, label, fn, disabled, danger] = item;
      // Disabled items stay in the menu, their reason in the tooltip, but
      // the arrow keys pass over them.
      const onclick = () => {
        if (disabled) return;
        // Chosen with the keyboard, focus goes back to the opener, before
        // whatever the item opens takes it.
        const refocus = menu.contains(document.activeElement);
        close();
        if (refocus && opener?.isConnected) opener.focus();
        fn();
      };
      const b = h(
        "button",
        { role: "menuitem", class: danger ? "danger" : "", tabindex: -1, "aria-disabled": disabled ? "true" : undefined, title: disabled, onclick },
        icon(ic, 14),
        label,
      );
      buttons.push(b);
      return b;
    }),
  );
  close = () => {
    menu.remove();
    document.removeEventListener("mousedown", onDown, true);
    document.removeEventListener("keydown", onKey);
    offLayer();
  };
  const onDown = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node)) close();
  };
  // The arrow keys work wherever focus is while the menu is open, except
  // while typing in an embedded input (such as the quick-tag box).
  const onKey = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (menuKey(e, buttons)) e.preventDefault();
  };
  const offLayer = openLayer(menu, close, opener);
  document.body.appendChild(menu);
  document.addEventListener("keydown", onKey);
  const w = menu.offsetWidth;
  let x = at instanceof HTMLElement ? at.getBoundingClientRect().right - w : at.x;
  let y = at instanceof HTMLElement ? at.getBoundingClientRect().bottom + 4 : at.y;
  // At a point, the menu opens up or to the left where it would not fit.
  if (!(at instanceof HTMLElement)) {
    if (x + w > window.innerWidth - 8) x -= w;
    if (y + menu.offsetHeight > window.innerHeight - 8) y -= menu.offsetHeight;
  }
  menu.style.top = `${Math.max(8, y)}px`;
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`;
  let closed = false;
  const originalClose = close;
  close = () => {
    if (closed) return;
    closed = true;
    originalClose();
  };
  setTimeout(() => {
    if (!closed && menu.isConnected) document.addEventListener("mousedown", onDown, true);
  });
  if (byKeyboard()) buttons.find((b) => !b.hasAttribute("aria-disabled"))?.focus();
}
