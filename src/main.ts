import { onFileDrop } from "mygo-runtime";
import * as pdfjs from "pdfjs-dist";
import { autoNoteHighlightEnabled } from "./appearance";
import { AssistantPanel } from "./ask";
import { ensureAll, forget } from "./autopdf";
import { Discover } from "./discover";
import { LibraryPage } from "./librarypage";
import { openLinksExternally } from "./extlinks";
import { suppressStrayNativeMenus } from "./nativemenu";
import { importReport, isFileDrag, isOutside } from "./importing";
import { openLayer } from "./keys";
import { listenCommands, menuChanged } from "./menubar";
import { night, toggleNight } from "./night";
import { formatShortcut, revealInFileManager } from "./platform";
import { withShortcut, type Command } from "./shortcuts";
import { LAYOUT_VERSION } from "./layout";
import { AnnotationsService, LibraryService, MenuService, NotesService, SettingsService, SyncService, TranslatorService, events, type LibraryPaper, type SyncInfo, type Task } from "./mygo";
import { NotesPanel } from "./notes";
import type { PaperLinkTarget, SideTab } from "./noteslogic";
import { extractLayout } from "./overlay";
import { QuickOpen } from "./quickopen";
import { Reader } from "./reader";
import { openSettings } from "./opensettings";
import { TabBar } from "./tabbar";
import { MAX_LOADED_TABS, TABS_STORAGE_KEY, TabModel, parseTabs, type HomeView } from "./tabs";
import { batchTranslateSummary, planBatchTranslate } from "./selection";
import { isActive, languageNames, libraryGeneration, openPaperId, paperById, paperURL, papers, setAllNoteTexts, setNoteText, setPapers, settings, taskShape, tasks, upsertPaper, upsertTask } from "./state";
import { clear, confirmDialog, errorMessage, estimateText, h, icon, iconButton, relTime, run, setText, toast, usageText, type Toast } from "./ui";
import { quitSyncText } from "./toastflow";
import { interruptedText, taskNotice, tasksBadge } from "./taskflow";
import { syncClick, syncIndicator } from "./syncbadge";
import { texNode, texPlain } from "./texmeta";
import { ASSISTANT_WIDTH, CHROME_KEY, clampWidth, memory, parseChrome } from "./viewmemory";
import "./style.css";

function makeHomeSwitch() {
  const libBtn = h(
    "button.seg",
    { type: "button", role: "tab", onclick: () => showHome("library") },
    icon("library", 14),
    "文献库",
  );
  const discoverBtn = h(
    "button.seg",
    { type: "button", role: "tab", title: withShortcut("发现论文", "search"), onclick: () => showHome("discover") },
    icon("compass", 14),
    "发现",
  );
  const el = h("div.segmented.home-seg", { role: "tablist", "aria-label": "首页视图" }, libBtn, discoverBtn);
  return {
    el,
    update(onLibrary: boolean) {
      libBtn.classList.toggle("active", onLibrary);
      libBtn.setAttribute("aria-selected", String(onLibrary));
      discoverBtn.classList.toggle("active", !onLibrary);
      discoverBtn.setAttribute("aria-selected", String(!onLibrary));
    },
  };
}

const assistant = new AssistantPanel();
const notes = new NotesPanel();
const libHomeSeg = makeHomeSwitch();
const discoverHomeSeg = makeHomeSwitch();
const discover = new Discover(discoverHomeSeg.el);
const tabs = new TabModel(MAX_LOADED_TABS);
/** Live Reader instances keyed by paperId, capped at MAX_LOADED_TABS. */
const readers = new Map<string, Reader>();
let activeReader: Reader | null = null;
let assistantPaperId: string | null | undefined = undefined;
let notesPaperId: string | null | undefined = undefined;
let syncingOpenPaper = false;
let viewSeq = 0;
const libraryPage = new LibraryPage({
  openPaper: (id) => openTab(id),
  openPaperNotes: (id) => {
    openTab(id);
    openSidePanel("notes", { focus: true });
  },
  openPaperAnnotations: (id) => {
    openTab(id);
    openSidePanel("notes");
    notes.showAnnotationsTab();
  },
  openPaperInBackground: (id) => openTab(id, { background: true }),
  openManyInBackground: (ids) => openManyTabs(ids),
  isPaperInTab: (id) => tabs.has(id),
  openDiscover: () => searchArxiv(),
  searchDiscover: (q) => openDiscoverSearch(q),
  searchAuthor: (author) => {
    showHome("discover");
    discover.searchAuthor(author);
  },
  searchCategory: (cat) => {
    showHome("discover");
    discover.searchCategory(cat);
  },
  translateMany: (ps) => translateMany(ps),
  deleteMany: (ps) => deleteMany(ps),
  importPDFs: () => importPDFs(),
  homeSwitch: libHomeSeg.el,
});
const quickOpen = new QuickOpen({
  openTabIds: () => tabs.tabs.map((t) => t.paperId),
  activeTabId: () => tabs.activeId,
  openPaper: (id, opts) => openTab(id, opts),
  discoverArxiv: (arxivId) => openDiscoverSearch(arxivId),
  discoverQuery: (q) => openDiscoverSearch(q),
});
// Links to web pages, as in the assistant's answers, open in the browser.
openLinksExternally();
// WebKit's own menu ("Reload") shows only where it is of use.
suppressStrayNativeMenus();

// ------------------------------------------------------------------ shell

const syncBtn = h("button.icon-btn.sync-btn", { type: "button", hidden: true, onclick: () => void syncBadgeClick() });
const syncIcon = h("span.sync-icon");
syncBtn.append(syncIcon);
const tasksBtn = h(
  "button.icon-btn.tasks-btn",
  { title: "翻译任务", "aria-label": "翻译任务", onclick: (e: MouseEvent) => showTasks(e.currentTarget as HTMLElement) },
  icon("tasks"),
);

const tabBar = new TabBar({
  activate: (id) => activateTab(id),
  close: (id) => closeTab(id),
  closeOthers: (id) => closeOtherTabs(id),
  closeRight: (id) => closeRightTabs(id),
  closeAll: () => closeAllTabs(),
  move: (id, toIndex) => moveTab(id, toIndex),
  quickOpen: () => quickOpen.open(),
  reveal: (id) => void run(() => LibraryService.reveal(id, "")),
  copyArxivLink: (id) => copyArxivLink(id),
  paper: (id) => paperById(id),
  isLoaded: (id) => readers.has(id),
});

const homeStage = h("div.home-stage");
const homeViewEl = h("div.home-view", homeStage);
const mainStage = h("div.main-stage", homeViewEl);
const main = h("main.main", mainStage);

// The right panel comes back as the user left it, before anything shows.
const stored = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const chrome = parseChrome(stored(CHROME_KEY), stored("askWidth"));

// Unified right panel with two tabs ("助手" / "笔记"), following the active paper tab.
let sideTab: SideTab = "assistant";
let sideTabWanted: SideTab = "assistant";
const askTabBtn = h(
  "button.side-tab",
  { type: "button", role: "tab", onclick: () => openSidePanel("assistant") },
  icon("message", 14),
  "助手",
);
const notesTabBtn = h(
  "button.side-tab",
  { type: "button", role: "tab", onclick: () => openSidePanel("notes", { focus: true }) },
  icon("note", 14),
  "笔记",
);
const sidePanel = h(
  "aside.ask-panel.side-panel",
  h(
    "div.side-tabs",
    { role: "tablist", "aria-label": "右侧面板" },
    h("div.side-tabs-group", askTabBtn, notesTabBtn),
    iconButton("x", "关闭右侧面板", () => closeSidePanel(), "side-close-btn"),
  ),
  h("div.side-content", assistant.el, notes.el),
);
sidePanel.style.width = `${chrome.assistantWidth}px`;
/** Tabs remembered from the last session, falling back to legacy memory.lastPaper. */
const bootTabs = parseTabs(stored(TABS_STORAGE_KEY), memory.lastPaper);

/** saveChrome remembers the right panel: open or not, and its width. */
function saveChrome() {
  // The width set, which a narrow window may squeeze the panel below.
  const width = (el: HTMLElement, w: number) => Math.round(parseFloat(el.style.width)) || w;
  chrome.assistant = assistantWanted;
  chrome.assistantWidth = width(sidePanel, chrome.assistantWidth);
  try {
    localStorage.setItem(CHROME_KEY, JSON.stringify(chrome));
  } catch {
    // Not remembered.
  }
}

// The right panel starts hidden; it opens from the title bar, shortcuts (⌥⌘A / ⌥⌘N),
// or when a question about a selection begins. Each paper tab remembers its own
// open/closed state and active side tab independently.
let assistantWanted = chrome.assistant;
const assistantToggle = iconButton("panel", withShortcut("论文助手", "assistant"), () => toggleSidePanelTab("assistant"));
const notesToggle = iconButton("note", withShortcut("笔记", "notes"), () => toggleSidePanelTab("notes"));

function applySideTab(tab: SideTab, show: boolean) {
  sideTab = tab;
  document.body.classList.toggle("no-assistant", !show);
  assistant.el.hidden = tab !== "assistant";
  notes.el.hidden = tab !== "notes";
  askTabBtn.classList.toggle("active", tab === "assistant");
  askTabBtn.setAttribute("aria-selected", String(tab === "assistant"));
  notesTabBtn.classList.toggle("active", tab === "notes");
  notesTabBtn.setAttribute("aria-selected", String(tab === "notes"));
  assistantToggle.classList.toggle("active", show && tab === "assistant");
  notesToggle.classList.toggle("active", show && tab === "notes");
  notes.setVisible(show && tab === "notes");
  menuChanged();
}

function openSidePanel(tab: SideTab, opts?: { focus?: boolean }) {
  applySideTab(tab, true);
  sideTabWanted = tab;
  if (tabs.activeId !== null) {
    tabs.setAssistant(tabs.activeId, true);
    tabs.setSideTab(tabs.activeId, tab);
    tabs.save(globalThis.localStorage);
    assistantWanted = true;
    saveChrome();
  }
  if (opts?.focus && tab === "notes") notes.focus();
}

function closeSidePanel() {
  applySideTab(sideTab, false);
  if (tabs.activeId !== null) {
    tabs.setAssistant(tabs.activeId, false);
    tabs.save(globalThis.localStorage);
    assistantWanted = false;
    saveChrome();
  }
}

function toggleSidePanelTab(tab: SideTab) {
  const hidden = document.body.classList.contains("no-assistant");
  if (hidden || sideTab !== tab) {
    openSidePanel(tab, { focus: tab === "notes" });
  } else {
    closeSidePanel();
  }
}

assistant.onShow = () => {
  openSidePanel("assistant");
};
// A conversation's selection card goes back to its page in the reader.
assistant.onJump = (paperId, page) => jumpToPaperLink({ paperId, page });
assistant.onSaveToNote = (paperId, markdown) => {
  void notes.appendMarkdown(paperId, markdown).then((ok) => {
    if (!ok) return;
    toast("已保存到笔记", "success", 3200, {
      label: "查看",
      run: () => {
        if (tabs.activeId !== paperId && paperById(paperId)) openTab(paperId);
        openSidePanel("notes");
      },
    });
  });
};
notes.onNoteTextUpdated = (paperId, text) => setNoteText(paperId, text);
notes.onJumpPaper = (target) => jumpToPaperLink(target);
notes.onSnip = () => void runRegionSnip();
notes.onDeleteAnnotation = (paperId, ann) => {
  void run(() => AnnotationsService.delete(paperId, ann.id)).then((ok) => {
    if (ok === undefined) return;
    readers.get(paperId)?.reloadAnnotations();
    void notes.refreshAnnotations(paperId);
    if (autoNoteHighlightEnabled.value) {
      void notes.removeAnnotationBlock(paperId, ann);
    }
  });
};

function jumpToPaperLink(target: PaperLinkTarget) {
  const { paperId, page, annotationId } = target;
  if (activeReader?.paperId === paperId) {
    if (annotationId) activeReader.showAnnotation(paperId, annotationId, page);
    else if (page && page > 0) activeReader.showPage(paperId, page);
    return;
  }
  if (!paperById(paperId)) {
    toast(`文献库中找不到论文：${paperId}`, "error", 4000);
    return;
  }
  pendingOpenPage =
    annotationId || (page && page > 0)
      ? { id: paperId, ...(page && page > 0 ? { page } : {}), ...(annotationId ? { annotationId } : {}) }
      : null;
  openTab(paperId);
}

async function runRegionSnip() {
  const reader = activeReader;
  const paperId = reader?.paperId;
  if (!reader || !paperId) {
    toast("请先打开一篇论文", "info", 2200);
    return;
  }
  try {
    const res = await reader.startCapture();
    if (!res) return;
    await notes.insertCapture(paperId, res.filename, res.page);
    openSidePanel("notes");
    toast(`已插入第 ${res.page} 页截图`, "success", 2000);
  } catch (err) {
    toast(`截取论文区域失败：${errorMessage(err)}`, "error", 5000);
  }
}

// The discover page, where the panel starts hidden, leads to the
// conversations of deleted papers.
assistant.onOrphans = (n) => discover.setOrphans(n);
discover.onOrphans = () => assistant.showOrphans();
const titlebar = h(
  "header.titlebar",
  tabBar.el,
  h("div.tb-right", syncBtn, tasksBtn, assistantToggle, notesToggle, iconButton("settings", `设置 (${formatShortcut({ mod: true, key: "," })})`, () => void openSettings())),
);

/** resizer is a drag handle on the right side panel's inner edge, which sets
 * its width within bounds and leaves the reader room; the width is remembered
 * as the drag ends. */
function resizer(panel: HTMLElement, bounds: { min: number; max: number }, label: string) {
  const handle = h("div.resizer.ask-resizer", {
    title: "拖动调整宽度",
    role: "separator",
    "aria-orientation": "vertical",
    "aria-label": label,
  });
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = panel.getBoundingClientRect().width;
    document.body.classList.add("resizing");
    handle.classList.add("dragging");
    const move = (ev: PointerEvent) => {
      const dx = startX - ev.clientX;
      panel.style.width = `${clampWidth(startW + dx, bounds, window.innerWidth, 0)}px`;
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointercancel", up);
      handle.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
      handle.classList.remove("dragging");
      saveChrome();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up, { once: true });
    handle.addEventListener("pointercancel", up, { once: true });
  });
  return handle;
}

const app = document.getElementById("app")!;
app.append(
  titlebar,
  h(
    "div.body",
    main,
    resizer(sidePanel, ASSISTANT_WIDTH, "调整右侧面板宽度"),
    sidePanel,
  ),
);
// Until the library is read, the right panel shows only if the active restored
// tab will show it.
applySideTab(
  (bootTabs.active !== null ? bootTabs.sideTab?.[bootTabs.active] : undefined) ?? "assistant",
  bootTabs.active !== null && (bootTabs.assistant?.[bootTabs.active] ?? assistantWanted),
);

// ---------------------------------------------------------------- library

/** showHome activates the pinned Home tab on either the discover or library page. */
function showHome(which: HomeView) {
  tabs.setHomeView(which);
  activateTab(null);
}

/** searchArxiv goes to the discover page, ready to search. */
function searchArxiv() {
  showHome("discover");
  discover.focus();
}

/** openDiscoverSearch switches to the Home tab's Discover view and runs q as-is. */
function openDiscoverSearch(q: string) {
  const trimmed = q.trim();
  if (!trimmed) return;
  discover.searchQuery(trimmed);
  showHome("discover");
}

/** deleteMany deletes selected papers with a single confirmation on the Go side. */
async function deleteMany(ps: readonly LibraryPaper[]) {
  if (ps.length === 0) return;
  if (ps.length === 1) {
    await run(() => LibraryService.delete(ps[0]!.id));
    return;
  }
  const n = await run(() => LibraryService.deleteMany(ps.map((p) => p.id)));
  if (n && n > 0) {
    toast(`已删除 ${n} 篇论文`, "success", 2400);
  }
}

/** ensurePaperLayout extracts and saves a paper's paragraphs without opening
 * it in the reader, so batch translation can queue unopened papers too. */
async function ensurePaperLayout(p: LibraryPaper): Promise<void> {
  if (await TranslatorService.hasLayout(p.id).catch(() => false)) return;
  const resp = await fetch(paperURL(p.id, p.file));
  if (!resp.ok) throw new Error(`PDF 无法读取（HTTP ${resp.status}）`);
  const data = new Uint8Array(await resp.arrayBuffer());
  const assets = new URL("pdfjs/", document.baseURI).href;
  const task = pdfjs.getDocument({
    data,
    cMapUrl: assets + "cmaps/",
    standardFontDataUrl: assets + "standard_fonts/",
    wasmUrl: assets + "wasm/",
    iccUrl: assets + "iccs/",
    enableXfa: false,
    fontExtraProperties: true,
  });
  try {
    const doc = await task.promise;
    const layout = await extractLayout(doc);
    if (layout.version !== LAYOUT_VERSION) throw new Error("段落数据版本不匹配");
    await TranslatorService.saveLayout(p.id, layout);
  } finally {
    await task.destroy().catch(() => {});
  }
}

// Batch translation requests run one after another so PDFs are analyzed and
// queued strictly in the order the user chose them.
let batchTranslateQueue: Promise<void> = Promise.resolve();

function translateMany(ps: readonly LibraryPaper[]) {
  const s = settings.value;
  if (!s?.translation.providerId || !s.translation.model) {
    toast("请先设置翻译使用的服务和模型", "info");
    void openSettings("translation");
    return;
  }
  const snapshot = ps.slice();
  batchTranslateQueue = batchTranslateQueue
    .then(() => runBatchTranslate(snapshot))
    .catch((err) => {
      toast(errorMessage(err), "error", 6000);
    });
}

async function runBatchTranslate(ps: readonly LibraryPaper[]) {
  const s = settings.value;
  if (!s?.translation.providerId || !s.translation.model) {
    toast("请先设置翻译使用的服务和模型", "info");
    void openSettings("translation");
    return;
  }
  const target = s.translation.targetLanguage;
  const targetName = languageNames[target] ?? target;
  const plan = planBatchTranslate(ps, target, tasks.value);
  let todo = plan.todo;
  let skippedDone = plan.done.length;
  const skippedActive = plan.active.length;
  if (todo.length === 0) {
    if (plan.done.length > 0) {
      const msg = `所选 ${plan.done.length} 篇论文已有${targetName}译文，是否使用当前设置重新翻译？`;
      if (!(await confirmDialog("重新翻译", msg, "重新翻译"))) return;
      todo = plan.done.map((paper) => ({ paper, mode: "start" as const }));
      skippedDone = 0;
    } else if (skippedActive > 0) {
      toast(`所选 ${skippedActive} 篇论文已在翻译队列中`, "info", 3200, {
        label: "查看任务",
        run: () => showTasks(tasksBtn),
      });
      return;
    } else {
      return;
    }
  }
  const progress = toast(`正在准备翻译（1/${todo.length}）…`, "info", Infinity);
  let queued = 0;
  let failed = 0;
  let firstError = "";
  try {
    for (let i = 0; i < todo.length; i++) {
      const item = todo[i]!;
      const cur = paperById(item.paper.id);
      if (!cur) continue;
      progress.update(`正在准备翻译（${i + 1}/${todo.length}）…`);
      try {
        await ensurePaperLayout(cur);
        if (item.mode === "resume") await TranslatorService.resume(cur.id, 0);
        else await TranslatorService.start(cur.id, 0);
        queued++;
      } catch (err) {
        failed++;
        firstError ||= errorMessage(err);
      }
    }
  } finally {
    progress();
  }
  const summary = batchTranslateSummary({ queued, skippedDone, skippedActive, failed, firstError });
  if (!summary) return;
  const action = queued > 0 ? { label: "查看任务", run: () => showTasks(tasksBtn) } : undefined;
  toast(summary.message, summary.kind, summary.kind === "error" ? 6000 : 4000, action);
}

/** importPDFs imports the PDFs at paths, or those the user picks, and
 * tells in one toast what came in, what failed and what was skipped. The
 * first paper that came in opens; it reports whether one did. */
async function importPDFs(paths?: string[]): Promise<boolean> {
  const res = await run(() => (paths ? LibraryService.importPaths(paths) : LibraryService.import()));
  if (!res) return false;
  for (const p of res.imported) upsertPaper(p);
  const report = importReport(res);
  if (report) toast(report.message, report.kind, report.ms);
  if (!res.imported.length) return false;
  openTab(res.imported[0]!.id);
  return true;
}

// PDFs opened with the app from Finder or dropped on its Dock icon, and
// the paper of a clicked notification, wait on the Go side until the page
// takes them: at start once the library is read, then whenever the Go side
// says more came. Takes go one after another, so what comes during the
// start opens after it.
let opening: Promise<void> = Promise.resolve();
let pendingOpenPage: { id: string; page?: number; annotationId?: string } | null = null;
function takeOpened(atStart: boolean): Promise<void> {
  opening = opening
    .then(async () => {
      const opened = await LibraryService.takeOpened().catch(() => null);
      if (opened?.files.length && (await importPDFs(opened.files))) return;
      if (opened?.paper && paperById(opened.paper)) {
        pendingOpenPage =
          opened.annotation || (opened.page && opened.page > 0)
            ? {
                id: opened.paper,
                ...(opened.page && opened.page > 0 ? { page: opened.page } : {}),
                ...(opened.annotation ? { annotationId: opened.annotation } : {}),
              }
            : null;
        openTab(opened.paper);
        return;
      }
      if (atStart) await syncActiveView();
    })
    .catch((err) => console.error("open:", err));
  return opening;
}

// Files dragged over the window show where they go; the Go side skips
// those that are not PDFs and names them.
const dropCue = h(
  "div.drop-cue",
  h("div.drop-cue-box", icon("upload", 28), h("strong", "松开以导入 PDF"), h("span", "其他类型的文件会被跳过")),
);
document.body.appendChild(dropCue);
let dropCueTimer = 0;
let pageDrag = false;
const hideDropCue = () => {
  clearTimeout(dropCueTimer);
  document.body.classList.remove("file-dragging");
};
window.addEventListener("dragstart", () => (pageDrag = true), true);
window.addEventListener("dragend", () => (pageDrag = false), true);
window.addEventListener("dragover", (e) => {
  if (pageDrag || !isFileDrag(e.dataTransfer?.types)) return;
  if ((e.target as HTMLElement | null)?.closest(".notes-pane")) {
    hideDropCue();
    return;
  }
  document.body.classList.add("file-dragging");
  // dragover comes every few dozen milliseconds while files are over the
  // page; once it stops, as when the drag is cancelled, the cue goes.
  clearTimeout(dropCueTimer);
  dropCueTimer = window.setTimeout(hideDropCue, 350);
});
window.addEventListener("dragleave", (e) => {
  if (isOutside(e.clientX, e.clientY, window.innerWidth, window.innerHeight)) hideDropCue();
});
window.addEventListener("drop", hideDropCue, true);

onFileDrop(({ paths, x, y }) => {
  hideDropCue();
  if (!paths.length) return;
  const hit = typeof x === "number" && typeof y === "number" ? document.elementFromPoint(x, y) : null;
  if (hit?.closest(".notes-pane") && !notes.el.hidden && !document.body.classList.contains("no-assistant")) {
    void notes.handleDroppedPaths(paths);
    return;
  }
  void importPDFs(paths);
});

// ------------------------------------------------------------------ tasks

const statusText: Record<string, string> = {
  queued: "排队中",
  preparing: "准备中",
  running: "翻译中",
  completed: "已完成",
  review: "完成（需检查）",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
};

/** renderTasksBadge shows on the tasks button how many tasks are under
 * way, and, apart, that some were interrupted and wait to go on. */
function renderTasksBadge() {
  const b = tasksBadge(tasks.value);
  setText(tasksBtn, "title", b.title);
  if (tasksBtn.getAttribute("aria-label") !== b.title) tasksBtn.setAttribute("aria-label", b.title);
  let badge = tasksBtn.querySelector<HTMLElement>(".badge-dot");
  if (!b.shown) return badge?.remove();
  badge ??= tasksBtn.appendChild(h("span.badge-dot", { "aria-hidden": "true" }));
  setText(badge, "textContent", b.text);
  badge.classList.toggle("warn", b.warn);
  badge.classList.toggle("dot", !b.text);
}

/** copyError puts a failed task's error on the clipboard. */
function copyError(t: Task) {
  void navigator.clipboard.writeText(t.message).then(
    () => toast("已复制错误信息", "success", 1500),
    (err) => toast(`复制失败：${errorMessage(err)}`, "error", 6000),
  );
}

/** revealLog shows the translation log of a task's paper in Finder. */
function revealLog(t: Task) {
  void run(() => TranslatorService.revealLog(t.paperId));
}

/** Closes the tasks popover while it is open. */
let closeTasks: (() => void) | null = null;

function showTasks(anchor: HTMLElement) {
  if (closeTasks) return closeTasks();
  const pop = h("div.tasks-popover");
  // The rows are drawn again when tasks come, go or change status; as a
  // task goes on, its row updates in place.
  let shape = "";
  const rows = new Map<string, (t: Task) => void>();
  const render = () => {
    const now = taskShape(tasks.value);
    if (now === shape) {
      for (const t of tasks.value) rows.get(t.id)?.(t);
      return;
    }
    shape = now;
    rows.clear();
    const hasFinished = tasks.value.some((t) => !isActive(t));
    clear(
      pop,
      h(
        "div.tasks-head",
        h("strong", "翻译任务"),
        hasFinished
          ? h("button.link", { onclick: () => void run(async () => {
              await TranslatorService.clearFinished();
              tasks.set(await TranslatorService.tasks());
            }) }, "清除已结束")
          : null,
      ),
      tasks.value.length === 0 ? h("p.muted.pad", "暂无任务。打开论文后点击“翻译”。") : null,
      tasks.value.map((t) => {
        const row = taskRow(t);
        rows.set(t.id, row.update);
        return row.el;
      }),
    );
  };
  const off = tasks.on(render);
  render();
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.top = `${r.bottom + 6}px`;
  pop.style.right = `${window.innerWidth - r.right}px`;
  const close = () => {
    pop.remove();
    off();
    document.removeEventListener("mousedown", onDown, true);
    offLayer();
    closeTasks = null;
  };
  const onDown = (e: MouseEvent) => {
    if (!pop.contains(e.target as Node) && !anchor.contains(e.target as Node)) close();
  };
  document.addEventListener("mousedown", onDown, true);
  const offLayer = openLayer(pop, close, anchor);
  closeTasks = close;
}

/** taskRow draws a task, with update to show its progress in place; a
 * change of status draws the row again (see taskShape). */
function taskRow(t: Task): { el: HTMLElement; update: (t: Task) => void } {
  const active = isActive(t);
  const msg = h("div.task-msg");
  const usage = h("div.task-usage");
  // What the run was predicted to take, beside what it took.
  const estimate = h("div.task-usage");
  const fill = h("div.fill");
  const bar = active ? h("div.bar", fill) : null;
  const foot = h("span.muted.small");
  const update = (t: Task) => {
    setText(msg, "textContent", `${statusText[t.status] ?? t.status} · ${t.message}`);
    const u = usageText(t.usage);
    setText(usage, "textContent", u);
    if (usage.hidden !== !u) usage.hidden = !u;
    const e = estimateText(t.estimate, true);
    setText(estimate, "textContent", e);
    if (estimate.hidden !== !e) estimate.hidden = !e;
    if (bar) {
      bar.classList.toggle("indeterminate", t.percent < 0);
      const width = `${t.percent < 0 ? 100 : t.percent}%`;
      if (fill.style.width !== width) fill.style.width = width;
    }
    setText(foot, "textContent", `${languageNames[t.target] ?? t.target}${t.model ? " · " + t.model : ""} · ${relTime(t.updatedAt)}`);
  };
  update(t);
  const el = h(
    "div.task-row",
    { class: t.status },
    h("div.task-title", { onclick: () => paperById(t.paperId) && (closeTasks?.(), openTab(t.paperId)) }, texNode(t.title)),
    msg,
    usage,
    estimate,
    bar,
    h(
      "div.task-foot",
      foot,
      h(
        "div",
        active ? h("button.link", { onclick: () => void run(() => TranslatorService.cancel(t.id)) }, "取消") : null,
        // A failure's error can be copied, as to report it, and its log
        // shown; so can the log of one that left paragraphs untranslated.
        t.status === "failed" ? h("button.link", { title: "复制完整的错误信息", onclick: () => copyError(t) }, "复制错误") : null,
        t.status === "failed" || t.status === "review"
          ? h("button.link", { title: revealInFileManager("这篇论文的翻译日志"), onclick: () => revealLog(t) }, "显示日志")
          : null,
        ["failed", "cancelled", "interrupted"].includes(t.status) ? h("button.link", { onclick: () => void run(() => TranslatorService.retry(t.id)) }, "重试") : null,
        t.status === "review" ? h("button.link", { title: "只翻译缺少的段落", onclick: () => void run(() => TranslatorService.retry(t.id)) }, "补译") : null,
        !active ? h("button.link", { onclick: () => void run(async () => {
          await TranslatorService.remove(t.id);
          tasks.set(tasks.value.filter((x) => x.id !== t.id));
        }) }, "移除") : null,
      ),
    ),
  );
  return { el, update };
}

// ------------------------------------------------------------- navigation

function renderTabs() {
  tabBar.render(tabs.tabs, tabs.activeId, tasks.value, tabs.homeView);
}

function copyArxivLink(paperId: string) {
  const p = paperById(paperId);
  if (!p?.absUrl) return;
  void navigator.clipboard.writeText(p.absUrl).then(
    () => toast("已复制 arXiv 链接", "success", 1500),
    (err) => toast(`复制失败：${errorMessage(err)}`, "error", 6000),
  );
}

function disposeReader(paperId: string, saveSnapshot = false) {
  const r = readers.get(paperId);
  if (!r) return;
  if (saveSnapshot) tabs.setSnapshot(paperId, r.snapshot());
  readers.delete(paperId);
  if (activeReader === r) activeReader = null;
  void r.dispose();
}

function evictReaders(ids: readonly string[]) {
  for (const id of ids) disposeReader(id, true);
}

function openTab(paperId: string, opts?: { background?: boolean }) {
  if (!paperById(paperId)) return;
  const res = tabs.open(paperId, opts);
  evictReaders(res.evicted);
  tabs.save(globalThis.localStorage);
  if (res.activated) {
    void syncActiveView();
  } else {
    renderTabs();
    libraryPage.refreshOpenTabs();
    menuChanged();
  }
}

function openManyTabs(paperIds: readonly string[]) {
  const valid = paperIds.filter((id) => !!paperById(id));
  if (tabs.openMany(valid).length === 0) return;
  tabs.save(globalThis.localStorage);
  renderTabs();
  libraryPage.refreshOpenTabs();
  menuChanged();
}

function activateTab(paperId: string | null) {
  if (paperId !== null && !tabs.has(paperId)) {
    openTab(paperId);
    return;
  }
  const res = tabs.activate(paperId);
  evictReaders(res.evicted);
  tabs.save(globalThis.localStorage);
  void syncActiveView();
}

function closeTab(paperId: string) {
  const r = readers.get(paperId);
  if (r) tabs.setSnapshot(paperId, r.snapshot());
  const res = tabs.close(paperId);
  for (const id of res.closed) disposeReader(id, false);
  evictReaders(res.evicted);
  tabs.save(globalThis.localStorage);
  void syncActiveView();
}

function closeOtherTabs(paperId: string) {
  for (const t of tabs.tabs) {
    if (t.paperId === paperId) continue;
    const r = readers.get(t.paperId);
    if (r) tabs.setSnapshot(t.paperId, r.snapshot());
  }
  const res = tabs.closeOthers(paperId);
  for (const id of res.closed) disposeReader(id, false);
  evictReaders(res.evicted);
  tabs.save(globalThis.localStorage);
  void syncActiveView();
}

function closeRightTabs(paperId: string) {
  const idx = tabs.indexOf(paperId);
  if (idx >= 0) {
    for (let i = idx + 1; i < tabs.tabs.length; i++) {
      const id = tabs.tabs[i]!.paperId;
      const r = readers.get(id);
      if (r) tabs.setSnapshot(id, r.snapshot());
    }
  }
  const res = tabs.closeRight(paperId);
  for (const id of res.closed) disposeReader(id, false);
  evictReaders(res.evicted);
  tabs.save(globalThis.localStorage);
  void syncActiveView();
}

function closeAllTabs() {
  for (const t of tabs.tabs.slice()) {
    const r = readers.get(t.paperId);
    if (r) tabs.setSnapshot(t.paperId, r.snapshot());
    const res = tabs.close(t.paperId);
    for (const id of res.closed) disposeReader(id, false);
    evictReaders(res.evicted);
  }
  tabs.save(globalThis.localStorage);
  void syncActiveView();
}

function moveTab(paperId: string, toIndex: number) {
  if (!tabs.move(paperId, toIndex)) return;
  tabs.save(globalThis.localStorage);
  renderTabs();
}

function reopenTab(): boolean {
  const res = tabs.reopen((id) => !!paperById(id));
  if (!res) return false;
  evictReaders(res.evicted);
  tabs.save(globalThis.localStorage);
  void syncActiveView();
  return true;
}

function stepTab(dir: 1 | -1): boolean {
  const res = tabs.step(dir);
  if (!res.changed) return false;
  evictReaders(res.evicted);
  tabs.save(globalThis.localStorage);
  void syncActiveView();
  return true;
}

function activateTabByNumber(n: number): boolean {
  const res = tabs.activateByNumber(n);
  if (!res) return false;
  evictReaders(res.evicted);
  tabs.save(globalThis.localStorage);
  void syncActiveView();
  return true;
}

async function syncActiveView() {
  const seq = ++viewSeq;
  const id = tabs.activeId;
  const p = paperById(id);
  const effectiveId = id && p ? id : null;
  if (id !== null && !p) {
    const pruned = tabs.removePaper(id);
    for (const rid of pruned.removed) disposeReader(rid, false);
    evictReaders(pruned.evicted);
    tabs.save(globalThis.localStorage);
    if (tabs.activeId !== null) {
      await syncActiveView();
      return;
    }
  }

  if (openPaperId.value !== effectiveId) {
    syncingOpenPaper = true;
    openPaperId.set(effectiveId);
    syncingOpenPaper = false;
  }
  const onLibrary = tabs.homeView === "library";
  libHomeSeg.update(onLibrary);
  discoverHomeSeg.update(onLibrary);

  if (activeReader && activeReader.paperId !== effectiveId) {
    activeReader.hide();
    activeReader = null;
  }

  if (!effectiveId || !p) {
    pendingOpenPage = null;
    homeViewEl.hidden = false;
    if (onLibrary) {
      discover.hide();
      libraryPage.attach(homeStage);
    } else {
      libraryPage.hide();
      discover.attach(homeStage);
    }
    document.title = "InfiArxiv";
    applySideTab("assistant", false);
    renderTabs();
    libraryPage.refreshOpenTabs();
    menuChanged();
    if (notesPaperId !== null) {
      notesPaperId = null;
      await notes.setPaper(null);
      if (seq !== viewSeq) return;
    }
    if (assistantPaperId !== null) {
      assistantPaperId = null;
      await assistant.setPaper(null);
      if (seq !== viewSeq) return;
    }
    if (!onLibrary) discover.focus();
  } else {
    homeViewEl.hidden = true;
    discover.hide();
    libraryPage.hide();
    const tab = tabs.get(p.id);
    const showSide = tab?.assistantOpen ?? assistantWanted;
    const nextSideTab = tab?.sideTab ?? sideTabWanted;
    applySideTab(nextSideTab, showSide);
    if (assistantPaperId !== p.id) {
      assistantPaperId = p.id;
      void assistant.setPaper(p.id);
    }
    if (notesPaperId !== p.id) {
      notesPaperId = p.id;
      void notes.setPaper(p.id);
    }
    let r = readers.get(p.id);
    let fresh = false;
    if (!r) {
      fresh = true;
      r = new Reader(assistant, () => void openSettings("translation"));
      r.onState = () => {
        if (activeReader === r) menuChanged();
      };
      r.onAnnotationsChanged = (paperId, list, ev, staleIds) => {
        notes.setAnnotations(paperId, list, staleIds);
        if (!ev || !autoNoteHighlightEnabled.value) return;
        if (ev.kind === "create") {
          void notes.upsertAnnotationBlock(paperId, ev.item);
        } else if (ev.kind === "update") {
          void notes.upsertAnnotationBlock(paperId, ev.item, ev.prev);
        } else if (ev.kind === "delete") {
          void notes.removeAnnotationBlock(paperId, ev.prev ?? ev.item);
        }
      };
      readers.set(p.id, r);
      mainStage.appendChild(r.el);
    }
    activeReader = r;
    renderTabs();
    await r.open(p, fresh ? tab?.snapshot : undefined);
    if (seq !== viewSeq) return;
    if (pendingOpenPage && pendingOpenPage.id === p.id) {
      const target = pendingOpenPage;
      pendingOpenPage = null;
      if (target.annotationId) r.showAnnotation(p.id, target.annotationId, target.page);
      else if (target.page) r.goToPage(target.page);
    }
    menuChanged();
  }
}

/** The prompt to go on with the tasks interrupted when the app last quit. */
let interruptedToast: Toast | null = null;
/** Whether the library was read: what the app is asked to open before
 * then waits for the start. */
let booted = false;

openPaperId.on((id) => {
  if (syncingOpenPaper) return;
  if (id === null) activateTab(null);
  else openTab(id);
});
papers.on(() => {
  if (booted) {
    const res = tabs.prune((id) => !!paperById(id));
    if (res.removed.length > 0) {
      for (const id of res.removed) disposeReader(id, false);
      evictReaders(res.evicted);
      tabs.save(globalThis.localStorage);
      if (res.activeChanged) void syncActiveView();
    }
  }
  renderTabs();
});
libraryGeneration.on(() => {
  for (const id of tabs.tabs.map((t) => t.paperId)) {
    tabs.close(id);
    disposeReader(id, false);
  }
  tabs.save(globalThis.localStorage);
  assistantPaperId = null;
  notesPaperId = null;
  void assistant.setPaper(null);
  void notes.setPaper(null);
  openPaperId.set(null);
  renderTabs();
});
tasks.on((list) => {
  renderTasksBadge();
  tabBar.updateTasks(list);
  // The prompt to go on with interrupted tasks goes once none are left,
  // as when they were retried or removed from the tasks.
  if (interruptedToast && !list.some((t) => t.status === "interrupted")) {
    interruptedToast();
    interruptedToast = null;
  }
});

events.taskChanged.on((t) => {
  const prev = tasks.value.find((x) => x.id === t.id);
  upsertTask(t);
  // A task that ends is told of wherever the user is, once, as its status
  // changes; its progress tells nothing. With the window in the
  // background, the Go side also sends a system notification.
  const note = taskNotice(prev, t, texPlain(paperById(t.paperId)?.title ?? t.title), usageText(t.usage));
  if (!note) return;
  const away = !document.hasFocus();
  if (note.action === "log") {
    toast(note.message, note.kind, Infinity, { label: "显示日志", run: () => revealLog(t) });
    return;
  }
  // The paper on show needs no button to open it.
  const shown = tabs.activeId === t.paperId;
  const open = shown || !paperById(t.paperId) ? undefined : { label: "打开", run: () => openTab(t.paperId) };
  // Missed while away, it waits for the user's return.
  toast(note.message, note.kind, away ? Infinity : t.usage ? 8000 : 5000, open);
});

/** offerResume asks, at start, to go on with the interrupted tasks. */
function offerResume() {
  const ids = tasks.value.filter((t) => t.status === "interrupted").map((t) => t.id);
  if (!ids.length) return;
  interruptedToast = toast(interruptedText(ids.length), "info", Infinity, {
    label: "继续",
    run: () =>
      void (async () => {
        interruptedToast = null;
        for (const id of ids) await run(() => TranslatorService.retry(id));
      })(),
  });
}

// Files opened with the app, and clicks on a translation's notification;
// those before the library is read wait for the start.
events.openRequested.on(() => {
  if (booted) void takeOpened(false);
});
// The menu bar's commands, from its items and their shortcuts
// (menubar.ts): tabs, the panels, the discover page's search and new
// conversations here, the rest the active reader's. Under a dialog none applies.
function runCommand(c: Command, target: EventTarget | null): boolean {
  if (document.querySelector(".overlay")) return false;
  switch (c) {
    case "quickOpen":
      quickOpen.open();
      return true;
    case "closeTab":
      if (tabs.activeId !== null) {
        closeTab(tabs.activeId);
        return true;
      }
      if (tabs.count === 0) {
        void MenuService.closeWindow();
        return true;
      }
      return false;
    case "reopenTab":
      return reopenTab();
    case "prevTab":
      return stepTab(-1);
    case "nextTab":
      return stepTab(1);
    case "assistant":
      toggleSidePanelTab("assistant");
      return true;
    case "notes":
      toggleSidePanelTab("notes");
      return true;
    case "night":
      toggleNight();
      return true;
    case "search":
      // The discover page shows at once, and its search box is focused,
      // its text selected to type over.
      showHome("discover");
      discover.focus(true);
      return true;
    case "newChat":
      if (!activeReader?.active) return false;
      assistant.onShow?.();
      void assistant.newThread();
      return true;
    default:
      return activeReader ? activeReader.command(c, target) : false;
  }
}
night.on(() => menuChanged());
listenCommands({
  run: runCommand,
  tab: (n) => {
    if (document.querySelector(".overlay")) return false;
    return activateTabByNumber(n);
  },
  state: () => {
    if (document.querySelector(".overlay")) return { enabled: [], checked: [] };
    const { enabled, checked } = activeReader ? activeReader.commandState() : { enabled: [], checked: [] };
    enabled.push("quickOpen", "assistant", "notes", "search", "night");
    if (tabs.activeId !== null) enabled.push("closeTab");
    if (tabs.canReopen) enabled.push("reopenTab");
    if (tabs.count > 0) enabled.push("prevTab", "nextTab");
    if (activeReader?.active) enabled.push("newChat");
    const sideShown = !document.body.classList.contains("no-assistant");
    if (sideShown && sideTab === "assistant") checked.push("assistant");
    if (sideShown && sideTab === "notes") checked.push("notes");
    if (night.value.on) checked.push("night");
    return { enabled, checked };
  },
});

// Settings: ⌘, from the app menu, and Ctrl+, in the window.
events.settingsOpen.on(() => void openSettings());
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === ",") {
    e.preventDefault();
    void openSettings();
  }
});

events.paperChanged.on((p) => {
  upsertPaper(p);
  renderTabs();
  const r = readers.get(p.id);
  if (r) void r.refresh(p);
  // A finished translation gets its PDF, whether the paper is open or not.
  ensureAll(p);
});
events.paperRemoved.on((id) => {
  forget(id);
  memory.forget(id);
  setNoteText(id, "");
  disposeReader(id, false);
  const res = tabs.removePaper(id);
  evictReaders(res.evicted);
  tabs.save(globalThis.localStorage);
  papers.set(papers.value.filter((p) => p.id !== id));
  if (res.activeChanged) void syncActiveView();
  else {
    renderTabs();
    libraryPage.refreshOpenTabs();
    menuChanged();
  }
  // Conversations kept when their paper was deleted are listed at once.
  if (tabs.activeId === null) assistant.refreshOrphans();
});

events.noteChanged.on((info) => {
  if (!info.paperId) {
    // Sync may have updated multiple papers' notes.
    void NotesService.noteTexts().then(setAllNoteTexts, () => {});
    void notes.checkExternal();
    return;
  }
  void notes.checkExternal(info.paperId);
  if (info.paperId !== notes.currentPaperId) {
    void NotesService.get(info.paperId).then(
      (n) => setNoteText(info.paperId, n.text),
      () => {},
    );
  }
});

events.annotationChanged.on((info) => {
  if (!info.paperId) {
    void refreshLibrary();
    for (const r of readers.values()) r.reloadAnnotations();
    void notes.refreshAnnotations();
    return;
  }
  if (info.source !== "app") {
    readers.get(info.paperId)?.reloadAnnotations();
  }
  void notes.refreshAnnotations(info.paperId);
});

// Flush pending note edits right before the window unloads.
window.addEventListener("pagehide", () => void notes.flush());
window.addEventListener("beforeunload", () => void notes.flush());

// ------------------------------------------------------------------- sync

// Each paper a sync changes comes as paperChanged or paperRemoved; once it
// ends, the list is read again whole, so nothing is missed.
let syncing = false;
let quitToast: Toast | null = null;
events.syncStatus.on((s) => {
  // Syncing before quitting shows how far it got, until the app quits;
  // stopping it quits at once, keeping what was synced.
  if (s.quitting && s.running) {
    if (quitToast) quitToast.update(quitSyncText(s));
    else
      quitToast = toast(quitSyncText(s), "info", Infinity, {
        label: "直接退出",
        run: () => void run(() => SyncService.cancel()),
      });
  }
  const finished = syncing && !s.running;
  syncing = s.running;
  if (!finished) return;
  if (s.changed > 0) void refreshLibrary();
  // The settings show their own syncs' failures; others are told here.
  if (s.lastError && !document.querySelector(".settings-nav")) toast(`文库同步失败：${s.lastError}`, "error", 8000);
});

async function refreshLibrary() {
  const [list, texts] = await Promise.all([LibraryService.list(), NotesService.noteTexts().catch(() => ({}))]);
  setPapers(list);
  setAllNoteTexts(texts);
}

// The sync indicator in the title bar shows when syncing is on: a click
// syncs now, or after a failure opens the sync settings.
let syncInfo: SyncInfo | null = null;
let syncShown: ReturnType<typeof syncIndicator> | null = null;
let syncIconState = "";

function renderSyncBadge() {
  const s = syncIndicator(!!settings.value?.sync.enabled, syncInfo, relTime, (iso) => new Date(iso).toLocaleString("zh-CN", { hour12: false }));
  syncShown = s;
  syncBtn.hidden = !s.visible;
  if (!s.visible) return;
  syncBtn.className = `icon-btn sync-btn ${s.state}`;
  syncBtn.title = s.title;
  syncBtn.setAttribute("aria-label", s.title.replace("\n", "，"));
  syncBtn.setAttribute("aria-busy", String(s.state === "running"));
  const iconName = s.state === "running" ? "refresh" : "cloud";
  if (iconName !== syncIconState) {
    syncIconState = iconName;
    syncIcon.replaceChildren(icon(iconName, 16));
  }
}

async function syncBadgeClick() {
  if (!syncShown) return;
  const act = syncClick(syncShown.state);
  if (act === "settings") return void openSettings("sync");
  if (act !== "sync") return;
  try {
    syncInfo = await SyncService.syncNow();
  } catch (err) {
    syncInfo = (await SyncService.status().catch(() => null)) ?? syncInfo;
    // A failed run is told by the status event; one that never began
    // (no server set) is told here, unless a sync was already running.
    if (!syncInfo?.lastError && !syncInfo?.running) toast(`同步失败：${errorMessage(err)}`, "error", 8000);
  }
  renderSyncBadge();
}

events.syncStatus.on((s) => {
  syncInfo = s;
  renderSyncBadge();
});
settings.on(renderSyncBadge);
// Its time reads "3 分钟前": kept fresh while the window stays open.
setInterval(renderSyncBadge, 30_000);
void SyncService.status().then((s) => {
  // An event that came while this was on its way is newer.
  syncInfo ??= s;
  renderSyncBadge();
}, () => {});

// ------------------------------------------------------------------- boot

(async () => {
  const [s, list, ts, texts] = await Promise.all([
    SettingsService.get(),
    LibraryService.list(),
    TranslatorService.tasks(),
    NotesService.noteTexts().catch(() => ({})),
  ]);
  settings.set(s);
  setPapers(list);
  tasks.set(ts);
  setAllNoteTexts(texts);
  // Restore persisted tabs (only the active one loads immediately).
  tabs.restore(bootTabs, (id) => !!paperById(id));
  tabs.save(globalThis.localStorage);
  // PDFs the app was launched with are imported and the first opens; else
  // the paper of the notification clicked to launch it, or the restored
  // active tab; otherwise the home page (library by default) shows.
  booted = true;
  await takeOpened(true);
  offerResume();
  // Translations finished before PDFs were made on their own get theirs,
  // one at a time in the background.
  setTimeout(() => papers.value.forEach(ensureAll), 5000);
  if (!s.providers.length) {
    toast("欢迎使用 InfiArxiv！请先在设置中添加模型服务。", "info", 6000);
    void openSettings("providers");
  }
})();
