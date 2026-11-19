// Library categories: the list at the top of the library that filters it,
// the dialog that puts a paper in categories, and the choice of category
// for papers added from arXiv.
import { LibraryService, events, type LibraryPaper } from "./mygo";
import { listAction, placeCategory } from "./listnav";
import { promptText } from "./prompt";
import { popupMenu } from "./reader";
import { Signal, papers, setPapers, upsertPaper } from "./state";
import { texNode } from "./texmeta";
import { clear, h, icon, isIME, modal, run, toast } from "./ui";

/** The library's categories, in order. */
export const categories = new Signal<string[]>([]);

/** What the library shows: a category, or every paper when null, and
 * only the starred ones when starred is set. The two combine. */
export interface LibraryView {
  category: string | null;
  starred: boolean;
}

function savedView(): LibraryView {
  try {
    const v = JSON.parse(localStorage.getItem("libraryView") ?? "") as Partial<LibraryView>;
    return { category: typeof v.category === "string" ? v.category : null, starred: v.starred === true };
  } catch {
    return { category: null, starred: false };
  }
}

export const libraryView = new Signal<LibraryView>(savedView());
libraryView.on((v) => localStorage.setItem("libraryView", JSON.stringify(v)));

function setView(v: Partial<LibraryView>) {
  libraryView.set({ ...libraryView.value, ...v });
}

/** inView reports whether the library's current view shows a paper. */
export function inView(p: LibraryPaper): boolean {
  const v = libraryView.value;
  return (!v.starred || p.starred) && (v.category === null || (p.tags ?? []).includes(v.category));
}

/** emptyText is what the library says when the view shows no paper, or
 * null to leave it to the keyword filter. */
export function emptyText(): string | null {
  const c = libraryView.value.category;
  if (c === null || papers.value.some((p) => (p.tags ?? []).includes(c))) return null;
  return "这个分类还没有论文。把论文拖到分类上，或在论文的右键菜单中选择“分类…”。";
}

function setCategories(list: string[]) {
  categories.set(list);
  const c = libraryView.value.category;
  if (c !== null && !list.includes(c)) setView({ category: null });
}

// Renaming or deleting a category changes many papers at once, so the
// list is read again.
events.categoriesChanged.on((list) => {
  setCategories(list);
  void LibraryService.list().then(setPapers);
});
void LibraryService.categories().then(setCategories);

// ------------------------------------------------------------ sidebar list

const paperType = "application/x-infiarxiv-paper";
const categoryType = "application/x-infiarxiv-category";

/** The category being dragged among the others: what is dragged cannot be
 * read before the drop, only its type. */
let draggedCategory: string | null = null;

/** dragPaper starts dragging a paper of the library onto a category. */
export function dragPaper(e: DragEvent, p: LibraryPaper) {
  if (!e.dataTransfer) return;
  e.dataTransfer.setData(paperType, p.id);
  e.dataTransfer.effectAllowed = "copy";
}

/** CategoryList is the list of categories at the top of the library. */
export class CategoryList {
  readonly el = h("div.cat-list");

  constructor() {
    const render = () => this.render();
    categories.on(render);
    papers.on(render);
    libraryView.on(render);
    this.render();
  }

  private render() {
    const v = libraryView.value;
    const count = new Map<string, number>();
    for (const p of papers.value) for (const t of p.tags ?? []) count.set(t, (count.get(t) ?? 0) + 1);
    const starred = papers.value.filter((p) => p.starred).length;
    clear(
      this.el,
      this.row("library", "全部", papers.value.length, v.category === null && !v.starred, () => setView({ category: null, starred: false })),
      this.row("star", "星标", starred, v.starred, () => setView({ starred: !v.starred }), {
        title: "只看星标论文，可以和分类一起筛选",
        drop: (id) => void run(async () => upsertPaper(await LibraryService.setStarred(id, true))),
      }),
      categories.value.map((c, i) =>
        this.row("tag", c, count.get(c) ?? 0, v.category === c, () => setView({ category: v.category === c ? null : c }), {
          menu: (at) => this.menu(at, c, i),
          drop: (id) => void addToCategory(id, c),
          name: c,
        }),
      ),
      h("button.cat-item.cat-new", { onclick: () => void newCategory() }, icon("plus", 14), h("span.cat-name", "新建分类")),
    );
  }

  private row(
    ic: string,
    label: string,
    n: number,
    active: boolean,
    onclick: () => void,
    opts: { title?: string; menu?: (at: HTMLElement | { x: number; y: number }) => void; drop?: (paperId: string) => void; name?: string } = {},
  ) {
    const el = h(
      "button.cat-item",
      {
        class: active ? "active" : "",
        title: opts.title ?? label,
        onclick,
        oncontextmenu: (e: MouseEvent) => {
          if (!opts.menu) return;
          e.preventDefault();
          opts.menu({ x: e.clientX, y: e.clientY });
        },
        // The context-menu key and Shift+F10 open the menu from the keyboard.
        onkeydown: (e: KeyboardEvent) => {
          if (!opts.menu || listAction(e, 0, 1) !== "menu") return;
          e.preventDefault();
          opts.menu(e.currentTarget as HTMLElement);
        },
      },
      icon(ic, 14),
      h("span.cat-name", label),
      h("span.cat-count", String(n)),
    );
    const accepts = (e: DragEvent) => {
      const types = e.dataTransfer?.types ?? [];
      return (types.includes(paperType) && !!opts.drop) || (types.includes(categoryType) && opts.name !== undefined);
    };
    // A paper dropped on a category goes in it, so the whole row lights up;
    // a category dropped among the others goes before or after the row,
    // by the half it is over, so a line shows where.
    const placing = (e: DragEvent): string[] | null => {
      if (!draggedCategory || opts.name === undefined || !e.dataTransfer?.types.includes(categoryType)) return null;
      const r = el.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      const order = placeCategory(categories.value, draggedCategory, opts.name, after);
      el.classList.toggle("drop-before", !!order && !after);
      el.classList.toggle("drop-after", !!order && after);
      return order;
    };
    const unmark = () => el.classList.remove("drop", "drop-before", "drop-after");
    el.addEventListener("dragover", (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      if (e.dataTransfer?.types.includes(paperType)) el.classList.add("drop");
      else placing(e);
    });
    el.addEventListener("dragleave", unmark);
    el.addEventListener("drop", (e) => {
      const order = placing(e);
      unmark();
      if (!accepts(e)) return;
      e.preventDefault();
      const paper = e.dataTransfer!.getData(paperType);
      if (paper) opts.drop?.(paper);
      else if (order) void reorder(order);
    });
    if (opts.name !== undefined) {
      const name = opts.name;
      el.draggable = true;
      el.addEventListener("dragstart", (e) => {
        draggedCategory = name;
        e.dataTransfer?.setData(categoryType, name);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      });
      el.addEventListener("dragend", () => (draggedCategory = null));
    }
    return el;
  }

  private menu(at: HTMLElement | { x: number; y: number }, c: string, i: number) {
    const list = categories.value;
    const move = (to: number) => {
      const next = list.slice();
      next.splice(i, 1);
      next.splice(to, 0, c);
      void reorder(next);
    };
    popupMenu(at, [
      ["edit", "重命名…", () => void renameCategory(c)],
      ["chevronUp", "上移", () => move(i - 1), i === 0 ? "已在最前" : undefined],
      ["chevronDown", "下移", () => move(i + 1), i === list.length - 1 ? "已在最后" : undefined],
      null,
      ["trash", "删除分类", () => void deleteCategory(c), undefined, true],
    ]);
  }
}

async function reorder(list: string[]) {
  const out = await run(() => LibraryService.reorderCategories(list));
  if (out) setCategories(out);
}

async function addToCategory(id: string, c: string) {
  const p = await run(() => LibraryService.addTag(id, c));
  if (!p) return;
  upsertPaper(p);
  toast(`已加入“${c}”`, "success", 1800);
}

/** promptName asks for a category name. */
function promptName(title: string, value: string, okLabel: string): Promise<string | null> {
  return promptText(title, { value, okLabel, placeholder: "例如：KV Cache、推理加速", maxlength: 40 });
}

async function newCategory() {
  const name = await promptName("新建分类", "", "创建");
  if (!name) return;
  const list = await run(() => LibraryService.createCategory(name));
  if (list) setCategories(list);
}

async function renameCategory(c: string) {
  const name = await promptName("重命名分类", c, "重命名");
  if (!name || name === c) return;
  // Read before the call: the change event may arrive first and clear it.
  const selected = libraryView.value.category === c;
  const list = await run(() => LibraryService.renameCategory(c, name));
  if (!list) return;
  setCategories(list);
  if (selected) setView({ category: list.includes(name) ? name : null });
}

async function deleteCategory(c: string) {
  if (await run(() => LibraryService.deleteCategory(c))) {
    if (libraryView.value.category === c) setView({ category: null });
  }
}

// ----------------------------------------------------------- paper dialog

/** editTags opens the dialog that puts a paper in categories. */
export function editTags(p: LibraryPaper) {
  const checked = new Set(p.tags ?? []);
  const names = categories.value.slice();
  const list = h("div.tag-choices");
  const render = () =>
    clear(
      list,
      names.length === 0 ? h("p.muted.small", "还没有分类，在下面新建一个。") : null,
      names.map((c) =>
        h(
          "label.check.tag-choice",
          h("input", {
            type: "checkbox",
            checked: checked.has(c),
            onchange: (e: Event) => ((e.target as HTMLInputElement).checked ? checked.add(c) : checked.delete(c)),
          }),
          h("span", c),
        ),
      ),
    );
  const input = h("input", { type: "text", placeholder: "新建分类", maxlength: 40 });
  const add = () => {
    const name = input.value.trim().replace(/\s+/g, " ");
    if (!name) return;
    if (!names.includes(name)) names.push(name);
    checked.add(name);
    input.value = "";
    render();
    input.focus();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !isIME(e)) add();
  });
  const save = async () => {
    if (input.value.trim()) add();
    const out = await run(() => LibraryService.setTags(p.id, names.filter((c) => checked.has(c))));
    if (!out) return;
    upsertPaper(out);
    close();
  };
  render();
  const close = modal(
    "分类",
    h(
      "div.confirm",
      h("div.tag-paper", texNode(p.title)),
      list,
      h("div.row", input, h("button", { onclick: add }, icon("plus", 14), "添加")),
      h("div.actions", h("button", { onclick: () => close() }, "取消"), h("button.primary", { onclick: () => void save() }, "保存")),
    ),
    { width: 400 },
  );
}

/** paperMenuItems are the category items of a paper's context menu. */
export function paperMenuItems(p: LibraryPaper): [string, string, () => void][] {
  const c = libraryView.value.category;
  const items: [string, string, () => void][] = [["tag", "分类…", () => editTags(p)]];
  if (c !== null && (p.tags ?? []).includes(c)) {
    items.push([
      "minus",
      `移出“${c}”`,
      () =>
        void run(async () =>
          upsertPaper(
            await LibraryService.setTags(
              p.id,
              (p.tags ?? []).filter((t) => t !== c),
            ),
          ),
        ),
    ]);
  }
  return items;
}

// --------------------------------------------------------- adding papers

/** CategoryPicker chooses the category papers added from arXiv go in. It
 * follows the category selected in the library, and is hidden while
 * there are none. */
export class CategoryPicker {
  readonly el = h("select.sort.cat-picker", { title: "从 arXiv 添加的论文放进哪个分类" });

  constructor() {
    const render = () => this.render();
    categories.on(render);
    libraryView.on(() => {
      this.el.value = libraryView.value.category ?? "";
    });
    this.render();
  }

  private render() {
    const value = this.el.value || libraryView.value.category || "";
    clear(
      this.el,
      h("option", { value: "" }, "不放进分类"),
      categories.value.map((c) => h("option", { value: c }, `放进“${c}”`)),
    );
    this.el.value = categories.value.includes(value) ? value : "";
    this.el.hidden = categories.value.length === 0;
  }

  /** file puts a paper just added in the chosen category, if any. */
  async file(p: LibraryPaper): Promise<LibraryPaper> {
    const c = this.el.hidden ? "" : this.el.value;
    if (!c) return p;
    const out = await run(() => LibraryService.addTag(p.id, c));
    if (!out) return p;
    toast(`已放进“${c}”`, "success", 1800);
    return out;
  }
}
