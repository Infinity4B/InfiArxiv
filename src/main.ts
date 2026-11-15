import { onFileDrop } from "mygo-runtime";
import { AssistantPanel } from "./ask";
import { ensureAll, forget } from "./autopdf";
import { CategoryList, dragPaper, emptyText, inView, libraryView, paperMenuItems } from "./categories";
import { Discover } from "./discover";
import { openLinksExternally } from "./extlinks";
import { importReport, isFileDrag, isOutside } from "./importing";
import { openLayer } from "./keys";
import { LibraryService, SettingsService, SyncService, TranslatorService, events, type LibraryPaper, type Task } from "./mygo";
import { Reader, popupMenu } from "./reader";
import { openSettings } from "./settings";
import { busyPapers, isActive, languageNames, openPaperId, paperById, papers, settings, taskShape, tasks, upsertPaper, upsertTask } from "./state";
import { clear, h, icon, iconButton, relTime, run, setText, shortAuthors, toast, usageText, type Toast } from "./ui";
import { quitSyncText } from "./toastflow";
import { texNode, titleMatches } from "./texmeta";
import "./style.css";

const assistant = new AssistantPanel();
const reader = new Reader(assistant, () => void openSettings("translation"));
const discover = new Discover();
// Links to web pages, as in the assistant's answers, open in the browser.
openLinksExternally();

// ------------------------------------------------------------------ shell

const filter = h("input.filter", { type: "search", placeholder: "筛选文献库…", oninput: () => renderLibrary() });
const libraryList = h("div.library-list");
const tasksBtn = h("button.icon-btn.tasks-btn", { title: "翻译任务", onclick: (e: MouseEvent) => showTasks(e.currentTarget as HTMLElement) }, icon("languages"));
const discoverNav = h("button.nav-item", { onclick: () => openPaperId.set(null) }, icon("compass"), "发现论文");
const categoryList = new CategoryList();

const sidebar = h(
  "aside.sidebar",
  h("div.sidebar-top", h("div.brand", h("span.logo"), "InfiArxiv")),
  h("nav.nav", discoverNav),
  h(
    "div.library-head",
    h("span", "文献库"),
    h("div.lib-actions", iconButton("upload", "导入 PDF", () => void importPDFs())),
  ),
  categoryList.el,
  h("div.filter-box", filter),
  libraryList,
);

const main = h("main.main");
// The assistant panel starts hidden; it opens from the title bar or when a
// question about a selection begins, and stays as the user left it while
// reading other papers.
let assistantWanted = false;
const assistantToggle = iconButton("panel", "论文助手", () => {
  assistantWanted = document.body.classList.contains("no-assistant");
  toggleAssistant(assistantWanted);
});
assistant.onShow = () => {
  assistantWanted = true;
  toggleAssistant(true);
};
// A conversation's selection card goes back to its page in the reader.
assistant.onJump = (paperId, page) => reader.showPage(paperId, page);
// The discover page, where the panel starts hidden, leads to the
// conversations of deleted papers.
assistant.onOrphans = (n) => discover.setOrphans(n);
discover.onOrphans = () => assistant.showOrphans();
const sidebarToggle = iconButton("sidebar", "侧边栏", () => document.body.classList.toggle("no-sidebar"));
const titlebar = h(
  "header.titlebar",
  h("div.tb-left", sidebarToggle),
  h("div.tb-center"),
  h("div.tb-right", tasksBtn, assistantToggle, iconButton("settings", "设置", () => void openSettings())),
);

// The assistant panel's width follows a drag handle on its left edge.
const resizer = h("div.resizer", { title: "拖动调整宽度" });
const savedWidth = Number(localStorage.getItem("askWidth"));
if (savedWidth >= 300 && savedWidth <= 900) assistant.el.style.width = `${savedWidth}px`;
resizer.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  resizer.setPointerCapture(e.pointerId);
  const startX = e.clientX;
  const startW = assistant.el.getBoundingClientRect().width;
  document.body.classList.add("resizing");
  const move = (ev: PointerEvent) => {
    const w = Math.max(300, Math.min(900, startW + (startX - ev.clientX), window.innerWidth - 560));
    assistant.el.style.width = `${w}px`;
  };
  const up = () => {
    resizer.removeEventListener("pointermove", move);
    document.body.classList.remove("resizing");
    localStorage.setItem("askWidth", String(Math.round(assistant.el.getBoundingClientRect().width)));
  };
  resizer.addEventListener("pointermove", move);
  resizer.addEventListener("pointerup", up, { once: true });
});

const app = document.getElementById("app")!;
app.append(titlebar, h("div.body", sidebar, main, resizer, assistant.el));

function toggleAssistant(show?: boolean) {
  const hidden = show === undefined ? !document.body.classList.contains("no-assistant") : !show;
  document.body.classList.toggle("no-assistant", hidden);
  assistantToggle.classList.toggle("active", !hidden);
}

// ---------------------------------------------------------------- library

/** The papers being translated when the list was drawn (busyPapers): the
 * list is drawn again when they change, not as a translation goes on. */
let libraryBusy = "";

function renderLibrary() {
  const q = filter.value.trim().toLowerCase();
  const list = papers.value.filter(
    (p) =>
      inView(p) &&
      (!q || titleMatches(p.title, q) || p.authors.join(" ").toLowerCase().includes(q) || (p.arxivId ?? "").includes(q)),
  );
  const current = openPaperId.value;
  libraryBusy = busyPapers(tasks.value);
  const active = new Set(tasks.value.filter(isActive).map((t) => t.paperId));
  clear(
    libraryList,
    list.length === 0 ? (papers.value.length ? h("div.lib-empty", emptyText() ?? "没有匹配的论文") : emptyLibrary()) : null,
    list.map((p) =>
      h(
        "div.lib-item",
        {
          class: p.id === current ? "active" : "",
          draggable: "true",
          ondragstart: (e: DragEvent) => dragPaper(e, p),
          onclick: () => openPaperId.set(p.id),
          oncontextmenu: (e: MouseEvent) => {
            e.preventDefault();
            libraryMenu(e.currentTarget as HTMLElement, p);
          },
        },
        h("div.lib-title", p.starred ? h("span.star", "★ ") : null, texNode(p.title)),
        h(
          "div.lib-meta",
          h("span", shortAuthors(p.authors, 2) || (p.arxivId ? "" : "本地 PDF")),
          active.has(p.id)
            ? h("span.tag.busy", "翻译中")
            : p.translations.length
              ? h("span.tag.done", p.translations.map((t) => languageNames[t.language]?.slice(0, 2) ?? t.language).join(" "))
              : null,
        ),
      ),
    ),
  );
}

/** emptyLibrary is the empty library, with the ways to fill it. */
function emptyLibrary(): HTMLElement {
  return h(
    "div.lib-empty.lib-welcome",
    h("p", "文献库还是空的。"),
    h("button.primary", { onclick: () => void importPDFs() }, icon("upload"), "导入 PDF…"),
    h("button", { onclick: () => searchArxiv() }, icon("compass"), "搜索 arXiv"),
    h("p.small", "也可以把 PDF 拖进窗口。"),
  );
}

/** searchArxiv goes to the discover page, ready to search. */
function searchArxiv() {
  if (openPaperId.value === null) discover.focus();
  else openPaperId.set(null);
}

function libraryMenu(anchor: HTMLElement, p: LibraryPaper) {
  popupMenu(anchor, [
    ["book", "打开", () => openPaperId.set(p.id)],
    ["star", p.starred ? "取消星标" : "加星标", () => void run(async () => upsertPaper(await LibraryService.setStarred(p.id, !p.starred)))],
    ...paperMenuItems(p),
    ["folder", "在访达中显示", () => void run(() => LibraryService.reveal(p.id, ""))],
    ...(p.absUrl ? [["external", "在 arXiv 打开", () => void LibraryService.openExternal(p.absUrl!)] as [string, string, () => void]] : []),
    ["trash", "删除", () => void run(() => LibraryService.delete(p.id))],
  ]);
}

/** importPDFs imports the PDFs at paths, or those the user picks, and
 * tells in one toast what came in, what failed and what was skipped. */
async function importPDFs(paths?: string[]) {
  const res = await run(() => (paths ? LibraryService.importPaths(paths) : LibraryService.import()));
  if (!res) return;
  for (const p of res.imported) upsertPaper(p);
  const report = importReport(res);
  if (report) toast(report.message, report.kind, report.ms);
  if (res.imported.length) openPaperId.set(res.imported[0]!.id);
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

onFileDrop(({ paths }) => {
  hideDropCue();
  if (paths.length) void importPDFs(paths);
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

function renderTasksBadge() {
  const n = tasks.value.filter(isActive).length;
  const badge = tasksBtn.querySelector<HTMLElement>(".badge-dot");
  if (!n) badge?.remove();
  else if (badge) setText(badge, "textContent", String(n));
  else tasksBtn.appendChild(h("span.badge-dot", String(n)));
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
    clear(
      pop,
      h("div.tasks-head", h("strong", "翻译任务"), h("button.link", { onclick: () => void run(async () => {
        await TranslatorService.clearFinished();
        tasks.set(await TranslatorService.tasks());
      }) }, "清除已结束")),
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
  const fill = h("div.fill");
  const bar = active ? h("div.bar", fill) : null;
  const foot = h("span.muted.small");
  const update = (t: Task) => {
    setText(msg, "textContent", `${statusText[t.status] ?? t.status} · ${t.message}`);
    const u = usageText(t.usage);
    setText(usage, "textContent", u);
    if (usage.hidden !== !u) usage.hidden = !u;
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
    h("div.task-title", { onclick: () => paperById(t.paperId) && (closeTasks?.(), openPaperId.set(t.paperId)) }, texNode(t.title)),
    msg,
    usage,
    bar,
    h(
      "div.task-foot",
      foot,
      h(
        "div",
        active ? h("button.link", { onclick: () => void run(() => TranslatorService.cancel(t.id)) }, "取消") : null,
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

async function showView(id: string | null) {
  discoverNav.classList.toggle("active", !id);
  const p = paperById(id);
  if (!id || !p) {
    // The reader keeps its paper while away, to show it again at once
    // where it was; a paper deleted from the library goes with it.
    reader.hide();
    if (reader.paperId && !paperById(reader.paperId)) void reader.close();
    discover.attach(main);
    await assistant.setPaper(null);
    toggleAssistant(false);
    discover.focus();
  } else {
    discover.hide();
    clear(main, reader.el);
    toggleAssistant(assistantWanted);
    void assistant.setPaper(p.id);
    await reader.open(p);
  }
  renderLibrary();
}

openPaperId.on((id) => void showView(id));
papers.on(() => renderLibrary());
libraryView.on(() => renderLibrary());
tasks.on((list) => {
  renderTasksBadge();
  if (busyPapers(list) !== libraryBusy) renderLibrary();
});

events.taskChanged.on((t) => {
  const prev = tasks.value.find((x) => x.id === t.id);
  upsertTask(t);
  if (prev && prev.status !== t.status) {
    if (t.status === "failed") toast(`翻译失败：${t.message}`, "error", 8000);
  }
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
  void reader.refresh(p);
  // A finished translation gets its PDF, whether the paper is open or not.
  ensureAll(p);
});
events.paperRemoved.on((id) => {
  forget(id);
  papers.set(papers.value.filter((p) => p.id !== id));
  // The reader may keep the paper while hidden.
  if (reader.paperId === id) void reader.close();
  if (openPaperId.value === id) openPaperId.set(null);
  // Conversations kept when their paper was deleted are listed at once.
  else assistant.refreshOrphans();
});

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
  papers.set(await LibraryService.list());
  if (openPaperId.value && !paperById(openPaperId.value)) openPaperId.set(null);
}

// ------------------------------------------------------------------- boot

(async () => {
  const [s, list, ts] = await Promise.all([SettingsService.get(), LibraryService.list(), TranslatorService.tasks()]);
  settings.set(s);
  papers.set(list);
  tasks.set(ts);
  await showView(null);
  // Translations finished before PDFs were made on their own get theirs,
  // one at a time in the background.
  setTimeout(() => papers.value.forEach(ensureAll), 5000);
  if (!s.providers.length) {
    toast("欢迎使用 InfiArxiv！请先在设置中添加模型服务。", "info", 6000);
    void openSettings("providers");
  }
})();
