// Library tags (stored in Paper.Tags + categories.json + tagcolors.json):
// the tag list on the left of the library page that filters the library, shared
// multi-tag filter state, tag color swatches, quick-tag autocomplete input,
// single/batch tag dialogs, and the Discover page's tag picker.
import { LibraryService, events, type LibraryPaper } from "./mygo";
import { TAG_COLORS, matchesTags, tagColorInfo, type TagFilterMode } from "./librarytable";
import { listAction, placeCategory } from "./listnav";
import { promptText } from "./prompt";
import { popupMenu, type MenuItem } from "./reader";
import { decodeDragPapers, encodeDragPapers } from "./selection";
import { Signal, paperById, papers, setPapers, upsertPaper } from "./state";
import { texNode } from "./texmeta";
import { clear, h, icon, isIME, modal, run, toast } from "./ui";

/** The library's tags, in order. */
export const categories = new Signal<string[]>([]);

/** Color token per tag name (e.g. "blue" or "#3b82f6"). */
export const tagColors = new Signal<Record<string, string>>({});

/** What the library shows: selected tag filters (AND or OR) and star filter.
 * Shared across the library page's tag pane, toolbar, and Discover's tag picker. */
export interface LibraryView {
  tags: string[];
  tagMode: TagFilterMode;
  starred: boolean;
}

interface LegacyLibraryView {
  category?: unknown;
  tags?: unknown;
  tagMode?: unknown;
  starred?: unknown;
}

function savedView(): LibraryView {
  try {
    const v = JSON.parse(localStorage.getItem("libraryView") ?? "") as LegacyLibraryView;
    const tags: string[] = [];
    if (Array.isArray(v.tags)) {
      for (const item of v.tags) {
        if (typeof item === "string" && item && !tags.includes(item)) tags.push(item);
      }
    } else if (typeof v.category === "string" && v.category) {
      tags.push(v.category);
    }
    const tagMode: TagFilterMode = v.tagMode === "any" ? "any" : "all";
    return { tags, tagMode, starred: v.starred === true };
  } catch {
    return { tags: [], tagMode: "all", starred: false };
  }
}

export const libraryView = new Signal<LibraryView>(savedView());
libraryView.on((v) => {
  try {
    localStorage.setItem("libraryView", JSON.stringify(v));
  } catch {
    // Storage unavailable.
  }
});

export function setLibraryView(v: Partial<LibraryView>) {
  libraryView.set({ ...libraryView.value, ...v });
}

/** toggleFilterTag selects a single tag on normal click, or toggles it in the
 * multi-tag filter on ⌘/Ctrl-click. */
export function toggleFilterTag(tag: string, multi: boolean) {
  const cur = libraryView.value.tags;
  if (multi) {
    const next = cur.includes(tag) ? cur.filter((t) => t !== tag) : [...cur, tag];
    setLibraryView({ tags: next });
    return;
  }
  const next = cur.length === 1 && cur[0] === tag ? [] : [tag];
  setLibraryView({ tags: next });
}

/** inView reports whether the library's current shared filter shows a paper. */
export function inView(p: LibraryPaper): boolean {
  const v = libraryView.value;
  return (!v.starred || p.starred) && matchesTags(p.tags, v.tags, v.tagMode);
}

/** emptyText is what the library view says when the active tag filter shows no
 * paper, or null to fall back to the generic filter message. */
export function emptyText(): string | null {
  const ts = libraryView.value.tags;
  if (ts.length === 0) return null;
  if (papers.value.some((p) => matchesTags(p.tags, ts, libraryView.value.tagMode))) return null;
  return ts.length === 1
    ? "这个标签还没有论文。把论文拖到标签上，或在论文的右键菜单中添加标签。"
    : "没有同时符合所选标签条件的论文。";
}

function setCategories(list: string[]) {
  categories.set(list);
  const kept = libraryView.value.tags.filter((t) => list.includes(t));
  if (kept.length !== libraryView.value.tags.length) setLibraryView({ tags: kept });
}

// Renaming or deleting a tag changes many papers at once, so the list is read
// again; a sequence number drops earlier stale reads when several papers are
// tagged in quick succession.
let listSeq = 0;
events.categoriesChanged.on((list) => {
  setCategories(list);
  const seq = ++listSeq;
  void LibraryService.list().then((ps) => {
    if (seq === listSeq) setPapers(ps);
  });
});
events.tagcolorsChanged.on((colors) => {
  tagColors.set(colors ?? {});
});
void LibraryService.categories().then(setCategories);
void LibraryService.tagColors().then((c) => tagColors.set(c ?? {}));

// ------------------------------------------------------------ tag chips & colors

/** applyTagColor sets the palette class or custom hex variable on el. */
export function applyTagColor(el: HTMLElement, name: string) {
  const info = tagColorInfo(tagColors.value[name]);
  if (!info) return;
  if (info.palette) {
    el.classList.add(`tc-${info.palette}`);
  } else if (info.hex) {
    el.classList.add("tc-custom");
    el.style.setProperty("--tag-hex", info.hex);
  }
}

/** tagDot renders a tiny colored dot for a tag, or null when uncolored. */
export function tagDot(name: string): HTMLElement | null {
  const info = tagColorInfo(tagColors.value[name]);
  if (!info) return null;
  const dot = h("span.tag-dot", { "aria-hidden": "true" });
  applyTagColor(dot, name);
  return dot;
}

/** tagChip renders an inline tag pill with the tag's color and optional
 * click or remove handler. */
export function tagChip(
  name: string,
  opts: {
    compact?: boolean;
    active?: boolean;
    title?: string;
    onClick?: (e: MouseEvent) => void;
    onRemove?: () => void;
  } = {},
): HTMLElement {
  const cls = ["tag-chip", opts.compact ? "compact" : "", opts.active ? "active" : "", opts.onClick ? "clickable" : ""]
    .filter(Boolean)
    .join(" ");
  const el = h(
    "span",
    {
      class: cls,
      title: opts.title ?? name,
      onclick: opts.onClick,
    },
    h("span.tag-chip-text", name),
    opts.onRemove
      ? h(
          "button.tag-chip-x",
          {
            type: "button",
            title: `移除标签“${name}”`,
            "aria-label": `移除标签“${name}”`,
            onclick: (e: MouseEvent) => {
              e.stopPropagation();
              opts.onRemove?.();
            },
          },
          icon("x", 10),
        )
      : null,
  );
  applyTagColor(el, name);
  return el;
}

/** tagColorPickerRow renders a compact swatch bar for assigning a tag's color. */
export function tagColorPickerRow(tagName: string, onPick?: () => void): HTMLElement {
  const cur = (tagColors.value[tagName] ?? "").toLowerCase();
  return h(
    "div.tag-color-row",
    { role: "group", "aria-label": "标签颜色" },
    TAG_COLORS.map((c) => {
      const selected = cur === c.id;
      return h("button.tag-swatch", {
        type: "button",
        class: selected ? "active" : "",
        title: c.label,
        "aria-label": `颜色：${c.label}`,
        "aria-pressed": String(selected),
        style: { "--swatch": c.swatch } as unknown as Partial<CSSStyleDeclaration>,
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          void setTagColor(tagName, c.id).then(() => onPick?.());
        },
      });
    }),
  );
}

export async function setTagColor(name: string, color: string) {
  const out = await run(() => LibraryService.setTagColor(name, color));
  if (out) tagColors.set(out);
}

// -------------------------------------------------------- quick tag input

/** createQuickTagInput builds a reusable tag input with live autocomplete,
 * keyboard navigation, and Enter-to-add (creating new tags on the fly). */
export function createQuickTagInput(opts: {
  placeholder?: string;
  existingTags?: () => readonly string[];
  onAdd: (tag: string) => void | Promise<void>;
  compact?: boolean;
}): HTMLElement {
  const input = h("input.quick-tag-input", {
    type: "text",
    placeholder: opts.placeholder ?? "添加标签，回车确认…",
    maxlength: 40,
    autocomplete: "off",
    spellcheck: false,
  });
  const drop = h("div.quick-tag-drop", { hidden: true });
  const wrap = h("div.quick-tag-wrap", { class: opts.compact ? "compact" : "" }, input, drop);

  interface Option {
    name: string;
    isNew: boolean;
  }
  let options: Option[] = [];
  let activeIdx = 0;

  const normalize = (s: string) => s.trim().replace(/\s+/g, " ");

  const buildOptions = (): Option[] => {
    const q = normalize(input.value);
    const ql = q.toLowerCase();
    const have = new Set(opts.existingTags?.() ?? []);
    const matched = categories.value
      .filter((c) => !have.has(c) && (!ql || c.toLowerCase().includes(ql)))
      .slice(0, 8)
      .map((name) => ({ name, isNew: false }));
    if (q && !categories.value.some((c) => c.toLowerCase() === ql) && !have.has(q)) {
      matched.push({ name: q, isNew: true });
    }
    return matched;
  };

  const renderDrop = () => {
    options = buildOptions();
    if (options.length === 0) {
      drop.hidden = true;
      clear(drop);
      return;
    }
    if (activeIdx >= options.length) activeIdx = 0;
    if (activeIdx < 0) activeIdx = options.length - 1;
    drop.hidden = false;
    clear(
      drop,
      options.map((opt, idx) => {
        const dot = opt.isNew ? icon("plus", 12) : (tagDot(opt.name) ?? icon("tag", 12));
        return h(
          "button.quick-tag-opt",
          {
            type: "button",
            class: idx === activeIdx ? "active" : "",
            onmousedown: (e: MouseEvent) => {
              e.preventDefault();
              void pick(opt.name);
            },
            onmouseenter: () => {
              activeIdx = idx;
              for (let i = 0; i < drop.children.length; i++) {
                drop.children[i]?.classList.toggle("active", i === activeIdx);
              }
            },
          },
          dot,
          h("span.quick-tag-opt-name", opt.isNew ? `新建标签 “${opt.name}”` : opt.name),
        );
      }),
    );
  };

  const pick = async (name: string) => {
    const clean = normalize(name);
    if (!clean) return;
    input.value = "";
    drop.hidden = true;
    await opts.onAdd(clean);
    if (input.isConnected && document.activeElement === input) renderDrop();
  };

  input.addEventListener("focus", () => {
    activeIdx = 0;
    renderDrop();
  });
  input.addEventListener("input", () => {
    activeIdx = 0;
    renderDrop();
  });
  input.addEventListener("blur", () => {
    setTimeout(() => {
      if (!wrap.contains(document.activeElement)) drop.hidden = true;
    }, 120);
  });
  input.addEventListener("keydown", (e) => {
    if (isIME(e)) return;
    if (e.key === "ArrowDown" && !drop.hidden && options.length) {
      e.preventDefault();
      e.stopPropagation();
      activeIdx = (activeIdx + 1) % options.length;
      renderDrop();
    } else if (e.key === "ArrowUp" && !drop.hidden && options.length) {
      e.preventDefault();
      e.stopPropagation();
      activeIdx = (activeIdx - 1 + options.length) % options.length;
      renderDrop();
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      const q = normalize(input.value);
      if (!drop.hidden && options[activeIdx]) {
        void pick(options[activeIdx]!.name);
      } else if (q) {
        void pick(q);
      }
    } else if (e.key === "Escape" && !drop.hidden) {
      e.preventDefault();
      e.stopPropagation();
      drop.hidden = true;
    }
  });

  return wrap;
}

// ----------------------------------------------------------- category list

const paperType = "application/x-infiarxiv-paper";
const categoryType = "application/x-infiarxiv-category";

/** The tag being dragged among the others: what is dragged cannot be
 * read before the drop, only its type. */
let draggedCategory: string | null = null;

/** dragPapers starts dragging one or more library papers onto a tag or
 * the starred filter. */
export function dragPapers(e: DragEvent, ids: readonly string[]) {
  if (!e.dataTransfer || ids.length === 0) return;
  e.dataTransfer.setData(paperType, encodeDragPapers(ids));
  e.dataTransfer.effectAllowed = "copy";
  if (ids.length > 1) {
    const badge = h("div.drag-badge", `${ids.length} 篇论文`);
    document.body.appendChild(badge);
    e.dataTransfer.setDragImage(badge, 12, 12);
    setTimeout(() => badge.remove(), 0);
  }
}

/** CategoryList is the tag list on the left of the library page, with pinned
 * "全部论文" and "星标" rows at the top and scrollable custom tags below. */
export class CategoryList {
  readonly el = h("div.cat-list");

  constructor() {
    const render = () => this.render();
    categories.on(render);
    tagColors.on(render);
    papers.on(render);
    libraryView.on(render);
    this.render();
  }

  private render() {
    const v = libraryView.value;
    const count = new Map<string, number>();
    for (const p of papers.value) for (const t of p.tags ?? []) count.set(t, (count.get(t) ?? 0) + 1);
    const starred = papers.value.filter((p) => p.starred).length;
    const multiMode =
      v.tags.length >= 2
        ? h(
            "div.cat-mode-row",
            h("span.muted.small", `已选 ${v.tags.length} 个标签`),
            h(
              "div.cat-mode-actions",
              h(
                "button.link.small",
                {
                  type: "button",
                  title: "切换多标签匹配方式",
                  onclick: () => setLibraryView({ tagMode: v.tagMode === "all" ? "any" : "all" }),
                },
                v.tagMode === "all" ? "满足全部" : "满足任一",
              ),
              h(
                "button.link.small",
                { type: "button", onclick: () => setLibraryView({ tags: [] }) },
                "清除",
              ),
            ),
          )
        : null;
    const fixed = h(
      "div.cat-fixed",
      this.row("library", "全部论文", papers.value.length, v.tags.length === 0 && !v.starred, () => setLibraryView({ tags: [], starred: false }), {
        kind: "all",
      }),
      this.row("star", "星标", starred, v.starred, () => setLibraryView({ starred: !v.starred }), {
        kind: "starred",
        title: "只看星标论文，可以和标签一起筛选",
        drop: (ids) => void starByIds(ids),
      }),
    );
    const scroll = h(
      "div.cat-scroll",
      categories.value.map((c, i) =>
        this.row("tag", c, count.get(c) ?? 0, v.tags.includes(c), (e) => toggleFilterTag(c, e.metaKey || e.ctrlKey), {
          kind: "tag",
          title: `${c}（⌘点击可多选标签）`,
          menu: (at) => this.menu(at, c, i),
          drop: (ids) => void addManyToCategory(ids, c),
          name: c,
        }),
      ),
      h("button.cat-item.cat-new", { type: "button", onclick: () => void newCategory() }, icon("plus", 14), h("span.cat-name", "新建标签")),
    );
    clear(this.el, fixed, multiMode, scroll);
  }

  private row(
    ic: string,
    label: string,
    n: number,
    active: boolean,
    onclick: (e: MouseEvent) => void,
    opts: { kind?: string; title?: string; menu?: (at: HTMLElement | { x: number; y: number }) => void; drop?: (paperIds: string[]) => void; name?: string } = {},
  ) {
    const dot = opts.name !== undefined ? tagDot(opts.name) : null;
    const dataset: Record<string, string> = {};
    if (opts.kind) dataset.kind = opts.kind;
    if (opts.name !== undefined) dataset.cat = opts.name;
    const el = h(
      "button.cat-item",
      {
        type: "button",
        class: active ? "active" : "",
        title: opts.title ?? label,
        dataset,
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
      dot ?? icon(ic, 14),
      h("span.cat-name", label),
      h("span.cat-count", String(n)),
    );
    const accepts = (e: DragEvent) => {
      const types = e.dataTransfer?.types ?? [];
      return (types.includes(paperType) && !!opts.drop) || (types.includes(categoryType) && opts.name !== undefined);
    };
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
      const ids = decodeDragPapers(e.dataTransfer!.getData(paperType));
      if (ids.length) opts.drop?.(ids);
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
      { custom: (close) => h("div.menu-custom", h("div.menu-label", "标签颜色"), tagColorPickerRow(c, close)) },
      null,
      ["edit", "重命名…", () => void renameCategory(c)],
      ["chevronUp", "上移", () => move(i - 1), i === 0 ? "已在最前" : undefined],
      ["chevronDown", "下移", () => move(i + 1), i === list.length - 1 ? "已在最后" : undefined],
      null,
      ["trash", "删除标签", () => void deleteCategory(c), undefined, true],
    ]);
  }
}

async function reorder(list: string[]) {
  const out = await run(() => LibraryService.reorderCategories(list));
  if (out) setCategories(out);
}

export async function addTagToPaper(id: string, c: string) {
  const p = await run(() => LibraryService.addTag(id, c));
  if (!p) return;
  upsertPaper(p);
  toast(`已添加标签“${c}”`, "success", 1800);
}

export async function removeTagFromPaper(p: LibraryPaper, c: string) {
  const next = (p.tags ?? []).filter((t) => t !== c);
  const out = await run(() => LibraryService.setTags(p.id, next));
  if (!out) return;
  upsertPaper(out);
}

/** addManyToCategory adds one or more papers to tag c in one flow. */
export async function addManyToCategory(ids: readonly string[], c: string) {
  if (ids.length === 0) return;
  if (ids.length === 1) return addTagToPaper(ids[0]!, c);
  const todo = ids.filter((id) => !(paperById(id)?.tags ?? []).includes(c));
  if (todo.length === 0) {
    toast(`所选论文均已有标签“${c}”`, "info", 1800);
    return;
  }
  let ok = 0;
  for (const id of todo) {
    const out = await run(() => LibraryService.addTag(id, c));
    if (out) {
      upsertPaper(out);
      ok++;
    }
  }
  if (ok > 0) toast(`已为 ${ok} 篇论文添加标签“${c}”`, "success", 2000);
}

/** starMany stars or unstars a batch of papers, skipping those already in that state. */
export async function starMany(ps: readonly LibraryPaper[], starred: boolean) {
  const todo = ps.filter((p) => p.starred !== starred);
  if (todo.length === 0) {
    toast(starred ? "所选论文均已加星标" : "所选论文均未加星标", "info", 1800);
    return;
  }
  let ok = 0;
  for (const p of todo) {
    const out = await run(() => LibraryService.setStarred(p.id, starred));
    if (out) {
      upsertPaper(out);
      ok++;
    }
  }
  if (ok > 0) {
    toast(starred ? `已为 ${ok} 篇论文加星标` : `已取消 ${ok} 篇论文的星标`, "success", 2000);
  }
}

async function starByIds(ids: readonly string[]) {
  if (ids.length === 0) return;
  if (ids.length === 1) {
    const out = await run(() => LibraryService.setStarred(ids[0]!, true));
    if (out) upsertPaper(out);
    return;
  }
  const ps = ids.map((id) => paperById(id)).filter((p): p is LibraryPaper => !!p);
  if (ps.length) await starMany(ps, true);
}

export async function removeManyFromCategory(ps: readonly LibraryPaper[], c: string) {
  const todo = ps.filter((p) => (p.tags ?? []).includes(c));
  if (todo.length === 0) return;
  let ok = 0;
  for (const p of todo) {
    const out = await run(() => LibraryService.setTags(p.id, (p.tags ?? []).filter((t) => t !== c)));
    if (out) {
      upsertPaper(out);
      ok++;
    }
  }
  if (ok > 0) toast(`已从 ${ok} 篇论文移除标签“${c}”`, "success", 2000);
}

/** promptName asks for a tag name. */
function promptName(title: string, value: string, okLabel: string): Promise<string | null> {
  return promptText(title, { value, okLabel, placeholder: "例如：KV Cache、推理加速", maxlength: 40 });
}

async function newCategory() {
  const name = await promptName("新建标签", "", "创建");
  if (!name) return;
  const list = await run(() => LibraryService.createCategory(name));
  if (list) setCategories(list);
}

async function renameCategory(c: string) {
  const name = await promptName("重命名标签", c, "重命名");
  if (!name || name === c) return;
  const hadSelected = libraryView.value.tags.includes(c);
  const list = await run(() => LibraryService.renameCategory(c, name));
  if (!list) return;
  setCategories(list);
  if (hadSelected) {
    const next = libraryView.value.tags.map((t) => (t === c ? name : t)).filter((t, idx, arr) => list.includes(t) && arr.indexOf(t) === idx);
    setLibraryView({ tags: next });
  }
}

async function deleteCategory(c: string) {
  if (await run(() => LibraryService.deleteCategory(c))) {
    if (libraryView.value.tags.includes(c)) {
      setLibraryView({ tags: libraryView.value.tags.filter((t) => t !== c) });
    }
  }
}

// ----------------------------------------------------------- paper dialogs

/** editTags opens the dialog that manages a single paper's tags. */
export function editTags(p: LibraryPaper) {
  const checked = new Set(p.tags ?? []);
  const names = categories.value.slice();
  const list = h("div.tag-choices");
  const render = () =>
    clear(
      list,
      names.length === 0 ? h("p.muted.small", "还没有标签，在下面新建一个。") : null,
      names.map((c) =>
        h(
          "label.check.tag-choice",
          h("input", {
            type: "checkbox",
            checked: checked.has(c),
            onchange: (e: Event) => ((e.target as HTMLInputElement).checked ? checked.add(c) : checked.delete(c)),
          }),
          tagDot(c),
          h("span", c),
        ),
      ),
    );
  const input = h("input", { type: "text", placeholder: "新建标签", maxlength: 40 });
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
    "管理标签",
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

/** editTagsMany opens the batch tag dialog supporting BOTH adding and removing
 * tags across multiple selected papers (tri-state checkboxes). */
export function editTagsMany(ps: readonly LibraryPaper[]) {
  if (ps.length === 0) return;
  const names = categories.value.slice();
  // "keep" = untouched mixed state, "add" = add to all, "remove" = remove from all
  type BatchChoice = "keep" | "add" | "remove";
  const countIn = (c: string) => ps.filter((p) => (p.tags ?? []).includes(c)).length;
  const state = new Map<string, BatchChoice>();
  for (const c of names) {
    const have = countIn(c);
    state.set(c, have === ps.length ? "add" : have === 0 ? "remove" : "keep");
  }
  const initial = new Map(state);

  const list = h("div.tag-choices");
  const render = () =>
    clear(
      list,
      names.length === 0 ? h("p.muted.small", "还没有标签，在下面新建一个。") : null,
      names.map((c) => {
        const cur = state.get(c) ?? "remove";
        const have = countIn(c);
        const cb = h("input", {
          type: "checkbox",
          checked: cur === "add",
          onchange: () => {
            // Cycle: keep -> add -> remove -> add
            const next: BatchChoice = cur === "add" ? "remove" : "add";
            state.set(c, next);
            render();
          },
        });
        cb.indeterminate = cur === "keep";
        const hint =
          cur === "keep"
            ? `（部分已有 ${have}/${ps.length}）`
            : cur === "add" && initial.get(c) !== "add"
              ? "（将添加到全部）"
              : cur === "remove" && initial.get(c) !== "remove"
                ? "（将从全部移除）"
                : have === ps.length
                  ? "（全部已有）"
                  : "";
        return h(
          "label.check.tag-choice",
          cb,
          tagDot(c),
          h("span", c),
          hint ? h("span.muted.small", hint) : null,
        );
      }),
    );

  const input = h("input", { type: "text", placeholder: "新建标签", maxlength: 40 });
  const add = () => {
    const name = input.value.trim().replace(/\s+/g, " ");
    if (!name) return;
    if (!names.includes(name)) names.push(name);
    state.set(name, "add");
    input.value = "";
    render();
    input.focus();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !isIME(e)) add();
  });

  const save = async () => {
    if (input.value.trim()) add();
    const toAdd = names.filter((c) => state.get(c) === "add" && initial.get(c) !== "add");
    const toRemove = names.filter((c) => state.get(c) === "remove" && initial.get(c) !== "remove");
    close();
    if (toAdd.length === 0 && toRemove.length === 0) return;
    let changed = 0;
    for (const p of ps) {
      const curTags = (paperById(p.id)?.tags ?? p.tags ?? []).slice();
      let next = curTags.filter((t) => !toRemove.includes(t));
      for (const t of toAdd) {
        if (!next.includes(t)) next.push(t);
      }
      if (next.length === curTags.length && next.every((t, i) => t === curTags[i])) continue;
      const out = await run(() => LibraryService.setTags(p.id, next));
      if (out) {
        upsertPaper(out);
        changed++;
      }
    }
    if (changed > 0) {
      const parts: string[] = [];
      if (toAdd.length) parts.push(`添加 ${toAdd.length} 个`);
      if (toRemove.length) parts.push(`移除 ${toRemove.length} 个`);
      toast(`已为 ${changed} 篇论文${parts.join("、")}标签`, "success", 2200);
    }
  };

  render();
  const close = modal(
    "批量管理标签",
    h(
      "div.confirm",
      h("div.tag-paper", `已选 ${ps.length} 篇论文`),
      list,
      h("div.row", input, h("button", { onclick: add }, icon("plus", 14), "添加")),
      h("div.actions", h("button", { onclick: () => close() }, "取消"), h("button.primary", { onclick: () => void save() }, "应用")),
    ),
    { width: 420 },
  );
}

/** batchCategoryMenuItems are the tag items of a multi-paper context menu:
 * an embedded quick-tag autocomplete input, the batch dialog, and quick-remove
 * for active tag filters. */
export function batchCategoryMenuItems(ps: readonly LibraryPaper[]): MenuItem[] {
  const items: MenuItem[] = [
    {
      custom: (close) =>
        h(
          "div.menu-custom",
          createQuickTagInput({
            compact: true,
            placeholder: `为 ${ps.length} 篇添加标签…`,
            onAdd: async (tag) => {
              close();
              await addManyToCategory(ps.map((p) => p.id), tag);
            },
          }),
        ),
    },
    ["tag", "批量管理标签…", () => editTagsMany(ps)],
  ];
  for (const c of libraryView.value.tags) {
    if (ps.some((p) => (p.tags ?? []).includes(c))) {
      items.push(["minus", `移除标签“${c}”`, () => void removeManyFromCategory(ps, c)]);
    }
  }
  return items;
}

/** paperMenuItems are the tag items of a single paper's context menu:
 * quick-tag autocomplete input, removable current tags, and full tag dialog. */
export function paperMenuItems(p: LibraryPaper): MenuItem[] {
  const items: MenuItem[] = [
    {
      custom: (close) => {
        const chipsHost = h("div.menu-tag-chips");
        const drawChips = () => {
          const cur = paperById(p.id) ?? p;
          const ts = cur.tags ?? [];
          chipsHost.hidden = ts.length === 0;
          clear(
            chipsHost,
            ts.map((t) =>
              tagChip(t, {
                compact: true,
                onRemove: () => {
                  void removeTagFromPaper(cur, t).then(drawChips);
                },
              }),
            ),
          );
        };
        drawChips();
        const quick = createQuickTagInput({
          compact: true,
          placeholder: "快速添加标签…",
          existingTags: () => (paperById(p.id) ?? p).tags ?? [],
          onAdd: async (tag) => {
            await addTagToPaper(p.id, tag);
            drawChips();
            void close;
          },
        });
        return h("div.menu-custom", quick, chipsHost);
      },
    },
    ["tag", "管理标签…", () => editTags(paperById(p.id) ?? p)],
  ];
  for (const c of libraryView.value.tags) {
    if ((p.tags ?? []).includes(c)) {
      items.push(["minus", `移除标签“${c}”`, () => void removeTagFromPaper(p, c)]);
    }
  }
  return items;
}

// --------------------------------------------------------- adding papers

/** CategoryPicker chooses the tag papers added from arXiv get. It follows
 * the first tag selected in the library, and is hidden while there are none. */
export class CategoryPicker {
  readonly el = h("select.sort.cat-picker", { title: "从 arXiv 添加的论文加入到哪个标签" });

  constructor() {
    const render = () => this.render();
    categories.on(render);
    libraryView.on(() => {
      this.el.value = libraryView.value.tags[0] ?? "";
    });
    this.render();
  }

  private render() {
    const value = this.el.value || libraryView.value.tags[0] || "";
    clear(
      this.el,
      h("option", { value: "" }, "不加标签"),
      categories.value.map((c) => h("option", { value: c }, `加入到“${c}”`)),
    );
    this.el.value = categories.value.includes(value) ? value : "";
    this.el.hidden = categories.value.length === 0;
  }

  /** file puts a paper just added into the chosen tag, if any. */
  async file(p: LibraryPaper): Promise<LibraryPaper> {
    const c = this.el.hidden ? "" : this.el.value;
    if (!c) return p;
    const out = await run(() => LibraryService.addTag(p.id, c));
    if (!out) return p;
    toast(`已加入到“${c}”`, "success", 1800);
    return out;
  }
}
