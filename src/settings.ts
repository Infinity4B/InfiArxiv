// The settings dialog: model services, translation, questions, the app's
// appearance, where the library folder is, and syncing it.
import { FONT_FAMILIES, THEMES, TRANSLATION_FONTS, autoNoteHighlightOf, fontOf, linkPreviewOf, themeOf, type Theme, type TranslationFont } from "./appearance";
import { formatAppVersion } from "./appversion";
import { ensureAll } from "./autopdf";
import { autoFill, fillUses, presetFor, testModelFor, unset, usable } from "./firstsetup";
import { parseInteger, parsePrice, Tracker, type FormValues } from "./formstate";
import { openModelMenu, type ModelChoice } from "./modelpick";
import {
  LibraryService,
  NotesService,
  SettingsService,
  SyncService,
  events,
  type AskSettings,
  type CLIStatus,
  type Language,
  type LocationChange,
  type Preset,
  type Provider,
  type SyncInfo,
  type SyncSettings,
  type TranslationSettings,
} from "./mygo";
import { libraryGeneration, openPaperId, papers, setAllNoteTexts, setPapers, settings } from "./state";
import { categories, setLibraryView, tagColors } from "./categories";
import { altKeyName, revealInFileManager } from "./platform";
import { choose, clear, confirmDialog, errorMessage, h, icon, modal, relTime, run, toast } from "./ui";

export type Tab = "providers" | "translation" | "ask" | "appearance" | "library" | "sync";

let presets: Preset[] = [];
let languages: Language[] = [];
let appVersion: string | null = null;
let opening: Promise<void> | null = null;

async function reload() {
  const s = await SettingsService.get();
  settings.set(s);
  return s;
}

function field(label: string, control: Node, hint?: string) {
  return h("label.field", h("span.field-label", label), control, hint ? h("span.field-hint", hint) : null);
}

let fieldIds = 0;

/** secretField is a field for a key or password, hidden as typed, with a
 * button that shows it, to check what was pasted. The button sits beside
 * the input, outside its label, so it is no part of the input's name. */
function secretField(label: string, input: HTMLInputElement, what: string, hint?: string) {
  input.id ||= `secret-${++fieldIds}`;
  input.spellcheck = false;
  input.setAttribute("autocapitalize", "off");
  const toggle: HTMLButtonElement = h(
    "button.icon-btn.secret-toggle",
    {
      type: "button",
      title: `显示${what}`,
      "aria-label": `显示${what}`,
      "aria-pressed": "false",
      "aria-controls": input.id,
      onclick: () => {
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        toggle.setAttribute("aria-pressed", String(show));
        toggle.title = show ? `隐藏${what}` : `显示${what}`;
        clear(toggle, icon(show ? "eyeOff" : "eye", 15));
      },
    },
    icon("eye", 15),
  );
  return h("div.field", h("label.field-label", { for: input.id }, label), h("div.secret", input, toggle), hint ? h("span.field-hint", hint) : null);
}

/**
 * modelPicker is a button showing a model, with its service, that opens the
 * assistant panel's model menu: search, the models of each service, each
 * service's full list on request, and any name typed. only keeps to one
 * service; extra adds models to offer; onChange runs after each pick, and
 * the button sends a change event for the pane's unsaved mark.
 */
function modelPicker(
  initial: ModelChoice,
  opts: { label: string; empty: string; only?: string; extra?: () => ModelChoice[]; onChange?: (c: ModelChoice) => void },
) {
  let cur: ModelChoice = { providerId: initial.providerId, model: initial.model.trim() };
  let closeMenu: (() => void) | null = null;
  const button: HTMLButtonElement = h("button.model-field", { type: "button", "aria-haspopup": "true", "aria-expanded": "false", onclick: () => toggle() });
  const render = () => {
    const prov = cur.model ? settings.value!.providers.find((p) => p.id === cur.providerId) : undefined;
    const via = prov && !opts.only ? `${prov.name} · ` : "";
    const shown = prov ? via + cur.model : "";
    clear(
      button,
      prov ? h("span.model-field-name", via ? h("span.model-pick-prov", via) : null, cur.model) : h("span.model-field-name.muted", opts.empty),
      icon("chevronDown", 14),
    );
    button.title = shown;
    button.setAttribute("aria-label", `${opts.label}：${shown || opts.empty}`);
  };
  const open = () => {
    if (closeMenu) return;
    const close = openModelMenu(
      button,
      usable(settings.value!, cur.providerId, cur.model) ? cur : null,
      opts.extra?.() ?? [],
      (c) => {
        cur = c;
        render();
        opts.onChange?.(c);
        button.dispatchEvent(new Event("change", { bubbles: true }));
        button.focus();
      },
      {
        only: opts.only,
        foot: false,
        onClose: () => {
          closeMenu = null;
          button.setAttribute("aria-expanded", "false");
        },
      },
    );
    if (!close) return;
    closeMenu = close;
    button.setAttribute("aria-expanded", "true");
  };
  const toggle = () => (closeMenu ? closeMenu() : open());
  render();
  return { button, open, value: (): ModelChoice => cur };
}

/** pickerField is a field for a modelPicker: a div, not field()'s label,
 * so a click on its text doesn't open the menu. */
function pickerField(label: string, picker: { button: HTMLElement }, hint?: string) {
  return h("div.field", h("span.field-label", label), picker.button, hint ? h("span.field-hint", hint) : null);
}

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

/** readControls reads a form's controls: checkboxes as booleans, the rest as typed. */
function readControls(controls: Record<string, Control>): FormValues {
  const out: FormValues = {};
  for (const [k, c] of Object.entries(controls)) out[k] = c instanceof HTMLInputElement && c.type === "checkbox" ? c.checked : c.value;
  return out;
}

/** invalid points out a value that can't be saved; it returns false, for
 * the save that stops there. */
function invalid(input: HTMLElement, label: string, error: string): false {
  input.setAttribute("aria-invalid", "true");
  input.focus();
  toast(`“${label}”${error}`, "error", 6000);
  return false;
}

/** integer reads a whole number between min and max from input, or points
 * out that it isn't one and returns null. */
function integer(input: HTMLInputElement, label: string, min: number, max: number): number | null {
  const r = parseInteger(input.value, min, max);
  if (r.ok) return r.value;
  invalid(input, label, r.error);
  return null;
}

/** unsavedNote is shown next to a pane's save button while it has changes. */
const unsavedNote = () => h("span.unsaved", "有未保存的修改");

/** A pane's form: whether it has unsaved changes, and saving them, which
 * resolves false when they couldn't be saved. */
type PaneForm = { dirty(): boolean; save(): Promise<boolean> };

/** What a pane gets from the dialog: guard asks what to do with unsaved
 * changes before they would be lost and resolves true to go ahead; changed
 * updates the unsaved marks. */
type PaneContext = { guard(): Promise<boolean>; changed(): void; registerCleanup?: (cleanup: () => void) => void };

export async function openSettings(tab: Tab = "providers") {
  const open = document.querySelector<HTMLElement>(".settings-nav");
  if (open) {
    open.querySelector<HTMLElement>(`[data-tab="${tab}"]`)?.click();
    return;
  }
  if (opening) return opening;
  opening = (async () => {
  const [ver] = await Promise.all([
    appVersion === null ? SettingsService.appVersion().catch(() => "") : Promise.resolve(appVersion),
    presets.length
      ? Promise.resolve()
      : Promise.all([SettingsService.presets(), SettingsService.languages()]).then(([p, l]) => {
          presets = p;
          languages = l;
        }),
    reload(),
  ]);
  appVersion = ver;
  const nav = h("nav.settings-nav");
  const pane = h("div.settings-pane");
  const tabs: [Tab, string, string][] = [
    ["providers", "模型服务", "settings"],
    ["translation", "翻译", "languages"],
    ["ask", "提问", "message"],
    ["appearance", "外观", "contrast"],
    ["library", "文库", "library"],
    ["sync", "同步", "cloud"],
  ];
  let current: Tab = tab;
  let form: PaneForm | null = null;
  let renders = 0;
  let paneCleanup: (() => void) | null = null;
  const changed = () => {
    const dirty = form?.dirty() ?? false;
    pane.classList.toggle("dirty", dirty);
    for (const b of nav.querySelectorAll<HTMLElement>("button[data-tab]")) b.classList.toggle("dirty", dirty && b.dataset.tab === current);
  };
  let asking: Promise<boolean> | null = null;
  const ask = async (f: PaneForm): Promise<boolean> => {
    const label = tabs.find(([t]) => t === current)?.[1] ?? "设置";
    const c = await choose(
      "有未保存的修改",
      `“${label}”中的修改还没有保存。`,
      [
        { label: "取消", value: "cancel" },
        { label: "不保存", value: "discard" },
        { label: "保存", value: "save", kind: "primary" },
      ],
      "cancel",
      "save",
    );
    if (c === "cancel") return false;
    if (c === "discard") return true;
    return f.save();
  };
  /** guard asks about unsaved changes, once even if asked again meanwhile. */
  const guard = (): Promise<boolean> => {
    if (asking) return Promise.resolve(false);
    if (!form?.dirty()) return Promise.resolve(true);
    asking = ask(form).finally(() => (asking = null));
    return asking;
  };
  const ctx: PaneContext = { guard, changed, registerCleanup: (cleanup) => (paneCleanup = cleanup) };
  const show = (t: Tab) => {
    paneCleanup?.();
    paneCleanup = null;
    current = t;
    form = null;
    const token = ++renders;
    const use = (f: PaneForm | null | undefined) => {
      if (token !== renders) return;
      form = f ?? null;
      changed();
    };
    for (const b of nav.querySelectorAll<HTMLElement>("button[data-tab]")) {
      const on = b.dataset.tab === t;
      b.classList.toggle("active", on);
      if (on) b.setAttribute("aria-current", "true");
      else b.removeAttribute("aria-current");
    }
    pane.dataset.tab = t;
    pane.dataset.renderToken = String(token);
    pane.scrollTop = 0;
    if (t === "providers") use(providersPane(pane, ctx));
    if (t === "translation") use(translationPane(pane));
    if (t === "ask") use(askPane(pane));
    if (t === "appearance") use(appearancePane(pane));
    if (t === "library") void libraryPane(pane, token);
    if (t === "sync") void syncPane(pane, ctx, token).then(use);
    changed();
  };
  const select = async (t: Tab) => {
    if (t === current && pane.dataset.tab === t) return;
    if (await guard()) show(t);
  };
  // Typing into a field it pointed out clears the mark; any edit may change
  // whether the pane has unsaved changes.
  pane.addEventListener("input", (e) => {
    (e.target as Element).removeAttribute?.("aria-invalid");
    changed();
  });
  pane.addEventListener("change", changed);
  for (const [t, label, ic] of tabs) nav.appendChild(h("button", { dataset: { tab: t }, onclick: () => void select(t) }, icon(ic, 15), label));
  nav.appendChild(h("div.settings-version", { title: "当前版本" }, formatAppVersion(appVersion)));
  modal("设置", h("div.settings", nav, pane), { width: 860, beforeClose: async () => { const ok = await guard(); if (ok) paneCleanup?.(); return ok; } });
  show(tab);
  // The keyboard starts on the tab shown.
  nav.querySelector<HTMLElement>(".active")?.focus();
  })().finally(() => (opening = null));
  return opening;
}

// ----------------------------------------------------------- providers

const baseURLHint = (format: string) =>
  format === "anthropic"
    ? "填到域名即可，如 https://api.anthropic.com（也接受以 /v1 结尾）。"
    : "通常以 /v1 结尾，请求会发到 {Base URL}/chat/completions。";

function providersPane(pane: HTMLElement, ctx: PaneContext): PaneForm {
  const s = settings.value!;
  let editing: Provider | null = s.providers[0] ?? null;
  let tracker: Tracker | null = null;
  let saveForm = async () => true;
  const list = h("div.provider-list");
  const form = h("div.provider-form");
  const actionsBar = h("div.actions");

  /** pick edits p, or a new service for null, once unsaved changes are settled. */
  const pick = async (p: Provider | null) => {
    if ((p?.id ?? null) === (editing?.id ?? null)) return;
    if (!(await ctx.guard())) return;
    editing = p;
    renderList();
    renderForm();
  };

  const renderList = () => {
    const cur = settings.value!;
    clear(
      list,
      cur.providers.map((p) =>
        h(
          "button.provider-item",
          { class: editing?.id === p.id ? "active" : "", onclick: () => void pick(p) },
          h("div.pi-name", p.name),
          h("div.pi-sub", `${p.format === "anthropic" ? "Anthropic" : "OpenAI"} 格式 · ${p.hasKey ? "已保存 Key" : "无 Key"}`),
        ),
      ),
      h("button.provider-add", { onclick: () => void pick(null) }, icon("plus", 14), "添加服务"),
    );
  };

  /** renderForm shows the form for editing; draft, if given, puts back
   * changes made before it was redrawn. */
  const renderForm = (draft?: FormValues) => {
    const p = editing;
    const name = h("input", { value: p?.name ?? "", placeholder: "如：DeepSeek" });
    const format = h(
      "select",
      h("option", { value: "openai", selected: p?.format !== "anthropic" }, "OpenAI（/chat/completions）"),
      h("option", { value: "anthropic", selected: p?.format === "anthropic" }, "Anthropic（/v1/messages）"),
    );
    const base = h("input", { value: p?.baseURL ?? "", placeholder: "https://api.example.com/v1" });
    const baseHint = h("span.field-hint", baseURLHint(format.value));
    const updateHint = () => (baseHint.textContent = baseURLHint(format.value));
    format.addEventListener("change", updateHint);
    const key = h("input", { type: "password", placeholder: p?.hasKey ? "已保存（留空则不修改）" : "sk-…", autocomplete: "off" });
    const preset = h(
      "select",
      {
        onchange: () => {
          const pr = presets[Number(preset.value)];
          if (!pr) return;
          name.value = pr.name;
          format.value = pr.format;
          base.value = pr.baseURL;
          updateHint();
        },
      },
      h("option", { value: "" }, "从预设填充…"),
      presets.map((pr, i) => h("option", { value: String(i) }, `${pr.name}${pr.hint ? ` — ${pr.hint}` : ""}`)),
    );
    const testOut = h("div.test-out", { "aria-live": "polite" });
    const testHint = h("span.field-hint");
    /** The test starts with the translation model, or the preset's. */
    const testPick = p
      ? modelPicker(
          { providerId: p.id, model: testModelFor(settings.value!, p, presets) },
          {
            label: "测试用模型",
            empty: "选择测试用的模型…",
            only: p.id,
            extra: () => {
              const m = presetFor(presets, p)?.model;
              return m ? [{ providerId: p.id, model: m }] : [];
            },
          },
        )
      : null;
    /** A test that passes sets up what has no model yet. */
    const showTestHint = () => {
      const uses = fillUses(unset(settings.value!));
      testHint.textContent = uses
        ? `测试通过后，这个模型会直接用于${uses}，之后可以在对应的设置页中更换。`
        : "默认使用翻译所用的模型，也可以换一个。";
    };
    showTestHint();
    const test = async () => {
      if (!p || !testPick) return;
      const c = testPick.value();
      if (!c.model) {
        toast("请先选择测试用的模型");
        testPick.open();
        return;
      }
      clear(testOut, h("span.spinner"), " 测试中…");
      let reply: string;
      try {
        reply = await SettingsService.testModel(p.id, c.model);
      } catch (err) {
        clear(testOut, h("span.error", errorMessage(err)));
        return;
      }
      clear(testOut, h("span.ok", icon("check", 14), ` 连接成功，模型回复：${reply.slice(0, 80)}`));
      await adopt(c);
    };
    /** adopt puts a model that passed its test to use where none is set. */
    const adopt = async (c: ModelChoice) => {
      const cur = settings.value!;
      const fill = autoFill(cur, c);
      const uses = fillUses(fill);
      if (!uses) return;
      const done = await run(async () => {
        if (fill.translation) await SettingsService.saveTranslation({ ...cur.translation, providerId: c.providerId, model: c.model });
        if (fill.ask) await SettingsService.saveAskModel(c.providerId, c.model);
        return true;
      });
      await reload();
      showTestHint();
      if (!done) return;
      testOut.append(h("span.ok", `已用于${uses}。`));
      toast(`已用于${uses}：${c.model}`, "success", 6000);
    };
    // The preset and the test fields aren't saved.
    const read = () => readControls({ name, format, base, key });
    tracker = new Tracker(read);

    const save = async () => {
      const saved = await run(() =>
        SettingsService.saveProvider(
          { id: p?.id ?? "", name: name.value, format: format.value, baseURL: base.value, hasKey: false },
          key.value,
          false,
        ),
      );
      if (!saved) return false;
      editing = saved;
      await reload();
      toast("已保存", "success");
      renderList();
      renderForm();
      // A new service is tested next: the one click left before using it.
      if (!p) form.querySelector<HTMLElement>(".test-run")?.focus();
      return true;
    };
    saveForm = save;

    const remove = async (p: Provider) => {
      if (!(await confirmDialog("删除服务", `删除“${p.name}”？钥匙串中的 API Key 和这个服务的模型价格会一并删除，正在使用它的翻译或提问设置需要重新选择服务。`, "删除", true))) return;
      if ((await run(() => SettingsService.deleteProvider(p.id).then(() => true))) === undefined) return;
      await reload();
      editing = settings.value!.providers[0] ?? null;
      renderList();
      renderForm();
    };

    const clearKey = async (p: Provider) => {
      if (!(await confirmDialog("清除 API Key", `清除“${p.name}”保存在钥匙串中的 API Key？清除后需要重新填写才能使用这个服务。`, "清除", true))) return;
      const draft = read();
      if (!(await run(() => SettingsService.saveProvider(p, "", true)))) return;
      await reload();
      editing = settings.value!.providers.find((x) => x.id === p.id) ?? null;
      renderList();
      // Only the key was saved: other changes stay unsaved.
      renderForm({ ...draft, key: "" });
    };

    clear(
      form,
      h("h3", p ? "编辑服务" : "添加服务"),
      p ? null : field("预设", preset),
      field("名称", name),
      field("API 格式", format, "OpenAI 格式适用于大多数服务（DeepSeek、Qwen、Kimi、Gemini、OpenRouter、Ollama…）。"),
      h("label.field", h("span.field-label", "Base URL"), base, baseHint),
      secretField("API Key", key, " API Key", "保存在系统钥匙串中，不会写入设置文件。"),
      p && testPick
        ? h(
            "div.test-box",
            h("h4", "连接测试"),
            h("div.row", testPick.button, h("button.test-run", { onclick: () => void test() }, "测试")),
            testHint,
            testOut,
          )
        : null,
    );
    clear(
      actionsBar,
      p ? h("button.danger", { onclick: () => void remove(p) }, "删除") : null,
      p?.hasKey ? h("button", { onclick: () => void clearKey(p) }, "清除 Key") : null,
      h("div.spacer"),
      unsavedNote(),
      h("button.primary", { onclick: () => void save() }, "保存"),
    );
    if (draft) {
      name.value = String(draft.name ?? name.value);
      format.value = String(draft.format ?? format.value);
      base.value = String(draft.base ?? base.value);
      key.value = String(draft.key ?? "");
      updateHint();
    }
    ctx.changed();
  };

  clear(pane, h("div.providers", list, form), actionsBar);
  renderList();
  renderForm();
  return { dirty: () => tracker?.dirty ?? false, save: () => saveForm() };
}

/** paneModel is the model picker of the translation and question panes:
 * it picks the service and the model together. */
function paneModel(value: ModelChoice, onChange: () => void) {
  const s = settings.value!;
  // A service deleted since is no choice to keep.
  const initial = s.providers.some((p) => p.id === value.providerId) ? value : { providerId: "", model: value.model };
  return modelPicker(initial, {
    label: "模型",
    empty: s.providers.length ? "选择服务和模型…" : "请先在“模型服务”中添加服务",
    onChange,
  });
}

/** priceField edits what the chosen service's model costs, to estimate the
 * cost of translations and answers. Each model keeps its own price. check
 * reads the price typed, or points out what's wrong and returns null; save
 * saves what check read. */
function priceField(choice: () => ModelChoice) {
  const num = (placeholder: string) => h("input", { type: "number", min: 0, step: "any", placeholder });
  const input = num("0");
  const cached = num("同输入");
  const output = num("0");
  const currency = h("select", h("option", { value: "CNY" }, "人民币 ¥"), h("option", { value: "USD" }, "美元 $"));
  const load = () => {
    const c = choice();
    const p = settings.value!.prices?.[`${c.providerId}/${c.model.trim()}`];
    input.value = p?.input ? String(p.input) : "";
    cached.value = p?.cachedInput ? String(p.cachedInput) : "";
    output.value = p?.output ? String(p.output) : "";
    currency.value = p?.currency || "CNY";
  };
  load();
  type Price = { input: number; cachedInput: number; output: number; currency: string };
  const check = (): Price | null => {
    const out = { input: 0, cachedInput: 0, output: 0, currency: currency.value };
    for (const [k, el, label] of [
      ["input", input, "输入价格"],
      ["cachedInput", cached, "缓存命中输入价格"],
      ["output", output, "输出价格"],
    ] as const) {
      const r = parsePrice(el.value);
      if (!r.ok) return invalid(el, label, r.error) || null;
      out[k] = r.value;
    }
    return out;
  };
  const save = async (price: Price) => {
    const c = choice();
    const m = c.model.trim();
    if (!c.providerId || !m) return;
    await SettingsService.savePrice(c.providerId, m, price);
  };
  // A div, not field()'s label, as each input has its own label.
  const el = h(
    "div.field",
    h("span.field-label", "价格（可选，每百万 tokens）"),
    h("div.price-row", h("label", "输入", input), h("label", "缓存命中输入", cached), h("label", "输出", output), currency),
    h(
      "span.field-hint",
      "按服务和模型分别保存，用于估算翻译和回答的费用。留空则只统计 tokens；缓存命中价格留空时按输入价格计算。服务自己报告费用时（如 OpenRouter）以服务报告为准。",
    ),
  );
  return { el, check, save, load, controls: { priceInput: input, priceCached: cached, priceOutput: output, priceCurrency: currency } };
}

// --------------------------------------------------------- translation

/** The thinking modes of llm.ThinkingModes, with `recommended` marked. */
function thinkingSelect(value: string, recommended: string) {
  return h(
    "select",
    [
      ["auto", "自动匹配"],
      ["service-default", "服务默认"],
      ["enable-thinking-false", "关闭思考（enable_thinking=false）"],
      ["thinking-disabled", "关闭思考（thinking: disabled）"],
      ["reasoning-none", "关闭思考（reasoning_effort=none）"],
    ].map(([v, l]) => h("option", { value: v, selected: v === value }, v === recommended ? `${l}（推荐）` : l)),
  );
}

function translationPane(pane: HTMLElement): PaneForm {
  const t = settings.value!.translation;
  // The price shown is the picked model's.
  const model = paneModel({ providerId: t.providerId, model: t.model }, () => price.load());
  const thinking = thinkingSelect(t.thinkingMode, "auto");
  const source = h(
    "select",
    h("option", { value: "auto", selected: t.sourceLanguage === "auto" }, "自动检测"),
    languages.map((l) => h("option", { value: l.tag, selected: l.tag === t.sourceLanguage }, l.name)),
  );
  const target = h("select", languages.map((l) => h("option", { value: l.tag, selected: l.tag === t.targetLanguage }, l.name)));
  const batch = h("input", { type: "number", min: 1000, max: 30000, step: 1000, value: String(t.batchChars) });
  const concurrency = h("input", { type: "number", min: 1, max: 16, step: 1, value: String(t.concurrency) });
  const refs = h("input", { type: "checkbox", checked: t.references });
  const appendix = h("input", { type: "checkbox", checked: t.appendix });
  const price = priceField(model.value);
  const custom = h("textarea", { rows: 3, placeholder: "例如：术语表 attention → 注意力；token → 词元。译文使用书面语。" }, t.customPrompt);
  const tracker = new Tracker(() => ({
    ...readControls({ thinking, source, target, batch, concurrency, refs, appendix, custom, ...price.controls }),
    ...model.value(),
  }));
  const save = async () => {
    const batchChars = integer(batch, "每个请求的最大字符数", 1000, 30000);
    if (batchChars === null) return false;
    const n = integer(concurrency, "同时进行的请求数", 1, 16);
    if (n === null) return false;
    const pr = price.check();
    if (!pr) return false;
    const next: TranslationSettings = {
      ...model.value(),
      thinkingMode: thinking.value,
      sourceLanguage: source.value,
      targetLanguage: target.value,
      batchChars,
      concurrency: n,
      references: refs.checked,
      appendix: appendix.checked,
      customPrompt: custom.value,
    };
    const saved = await run(async () => {
      await SettingsService.saveTranslation(next);
      await price.save(pr);
      return true;
    });
    if (!saved) return false;
    tracker.reset();
    await reload();
    toast("翻译设置已保存", "success");
    return true;
  };
  clear(
    pane,
    h(
      "p.pane-intro",
      `阅读器识别论文段落后，把多个段落合并成一个请求发给模型，译文直接覆盖在原文对应位置，边翻译边显示（按住 ${altKeyName()} 键临时查看原文）。翻译完成后会自动生成译文 PDF，保存在文库文件夹中，也可以在阅读器工具栏的「导出 PDF」中导出译文 PDF 或对照版 PDF。`,
    ),
    pickerField("模型", model, "建议选择快速、便宜的非推理模型，如 deepseek-v4-flash、qwen-plus、gemini-2.5-flash、claude-haiku 系列。"),
    price.el,
    field("思考模式", thinking, "“自动匹配”会对已知支持的模型关闭思考，以提高速度、降低成本。"),
    h("div.grid2", field("源语言", source), field("目标语言", target)),
    h(
      "div.grid2",
      field("每个请求的最大字符数", batch, "多个段落合并成一个请求，模型能看到上下文，译文更连贯，请求也少得多。1000–30000，默认 6000。"),
      field("同时进行的请求数", concurrency, "1–16，默认 1，一次只发一个请求。服务允许时可调大以加快翻译；遇到限流（429）时调回 1。"),
    ),
    h(
      "div.field",
      h("div.check-row", h("label.check", refs, " 翻译参考文献"), h("label.check", appendix, " 默认翻译附录")),
      h("span.field-hint", "关闭时附录保留原文，可在阅读器中对单篇论文手动翻译附录"),
    ),
    field("附加要求", custom, "会加入翻译提示词，适合放术语表或风格要求。"),
    h("div.actions", h("div.spacer"), unsavedNote(), h("button.primary", { onclick: () => void save() }, "保存")),
  );
  return { dirty: () => tracker.dirty, save };
}

// ----------------------------------------------------------------- ask

function askPane(pane: HTMLElement): PaneForm {
  const a = settings.value!.ask;
  const model = paneModel({ providerId: a.providerId, model: a.model }, () => price.load());
  const thinking = thinkingSelect(a.thinkingMode, "service-default");
  const lang = h("input", { value: a.answerLanguage, placeholder: "留空则跟随提问语言，如：简体中文" });
  const ctx = h("input", { type: "number", min: 4000, max: 400000, step: 1000, value: String(a.contextChars) });
  const maxTokens = h("input", { type: "number", min: 256, max: 64000, step: 256, value: String(a.maxTokens) });
  const price = priceField(model.value);
  const custom = h("textarea", { rows: 4, placeholder: "例如：我是该领域的初学者，请多用类比解释。" }, a.customPrompt);
  const tracker = new Tracker(() => ({
    ...readControls({ thinking, lang, ctx, maxTokens, custom, ...price.controls }),
    ...model.value(),
  }));
  const save = async () => {
    const contextChars = integer(ctx, "论文上下文上限", 4000, 400000);
    if (contextChars === null) return false;
    const tokens = integer(maxTokens, "回答最大 tokens", 256, 64000);
    if (tokens === null) return false;
    const pr = price.check();
    if (!pr) return false;
    const next: AskSettings = {
      ...model.value(),
      thinkingMode: thinking.value,
      answerLanguage: lang.value.trim(),
      contextChars,
      maxTokens: tokens,
      customPrompt: custom.value,
    };
    const saved = await run(async () => {
      await SettingsService.saveAsk(next);
      await price.save(pr);
      return true;
    });
    if (!saved) return false;
    tracker.reset();
    await reload();
    toast("提问设置已保存", "success");
    return true;
  };
  clear(
    pane,
    h("p.pane-intro", "划线提问可以使用与翻译不同的模型。建议选择理解力强的模型，如 claude-sonnet / claude-opus、gpt-5、deepseek-reasoner、qwen-max。"),
    pickerField("模型", model),
    price.el,
    field(
      "思考模式",
      thinking,
      "“服务默认”保留模型的思考，适合需要推理的问题；想更快、更省，可以改为“自动匹配”（对已知模型关闭思考）或直接选一种关闭思考的方式。只对 OpenAI 格式的服务生效。",
    ),
    field("回答语言", lang),
    h(
      "div.grid2",
      field("论文上下文上限（字符）", ctx, "4000–400000。论文正文不超过上限时整篇发送，否则发送首页和划选处附近的页面。60000 字符约合 1.5–2 万 tokens。"),
      field("回答最大 tokens", maxTokens, "256–64000，包括模型思考用掉的 tokens。思考用完额度、还没写出回答时，会自动加倍重试一次。默认 8192。"),
    ),
    field("附加提示词", custom),
    h("div.actions", h("div.spacer"), unsavedNote(), h("button.primary", { onclick: () => void save() }, "保存")),
  );
  return { dirty: () => tracker.dirty, save };
}

// ---------------------------------------------------------- appearance

/** A translation to show each font with. */
const FONT_SAMPLE = "注意力机制让模型在生成每个词时关注输入中最相关的部分（Attention）。";

/** appearancePane chooses the theme and the font of translations. A choice
 * is saved and in force at once, as macOS's own appearance settings are:
 * the pane never has unsaved changes. */
function appearancePane(pane: HTMLElement): PaneForm {
  const a = settings.value!.appearance;
  const radios = <T extends string>(name: string, choices: readonly [T, string][], on: T, label: (v: T, text: string) => Node | string) =>
    choices.map(([v, text]) =>
      h("label.check.choice", h("input", { type: "radio", name, value: v, checked: v === on }), label(v, text)),
    );
  const themes = radios<Theme>("appearance-theme", THEMES, themeOf(a), (_, text) => ` ${text}`);
  const fonts = radios<TranslationFont>("appearance-font", TRANSLATION_FONTS, fontOf(a), (v, text) =>
    h("span.font-choice", h("span", text), h("span.font-sample", { style: { fontFamily: FONT_FAMILIES[v] } }, FONT_SAMPLE)),
  );
  const linkPreview = h("input", { type: "checkbox", checked: linkPreviewOf(a), onchange: () => void save() });
  const autoNoteHighlight = h("input", { type: "checkbox", checked: autoNoteHighlightOf(a), onchange: () => void save() });
  const picked = <T extends string>(els: HTMLElement[]) => els.map((l) => l.querySelector("input")!).find((i) => i.checked)?.value as T;
  const pick = (els: HTMLElement[], v: string) => {
    for (const l of els) {
      const i = l.querySelector("input")!;
      i.checked = i.value === v;
    }
  };
  // Saves go one after another, each of what is picked when it starts; one
  // that fails puts the choices back to what was saved last.
  let saving = Promise.resolve();
  const save = () =>
    (saving = saving.then(async () => {
      const next = {
        theme: picked<Theme>(themes),
        translationFont: picked<TranslationFont>(fonts),
        linkPreview: linkPreview.checked,
        autoNoteHighlight: autoNoteHighlight.checked,
      };
      const cur = settings.value!.appearance;
      if (
        next.theme === themeOf(cur) &&
        next.translationFont === fontOf(cur) &&
        next.linkPreview === linkPreviewOf(cur) &&
        next.autoNoteHighlight === autoNoteHighlightOf(cur)
      ) {
        return;
      }
      const ok = await run(async () => {
        await SettingsService.saveAppearance(next);
        return true;
      });
      if (ok) {
        await run(reload);
        return;
      }
      // Only on failure: a choice made meanwhile is for the next save.
      const now = settings.value!.appearance;
      pick(themes, themeOf(now));
      pick(fonts, fontOf(now));
      linkPreview.checked = linkPreviewOf(now);
      autoNoteHighlight.checked = autoNoteHighlightOf(now);
    }));
  const group = (label: string, choices: HTMLElement[], hint: string) =>
    h(
      "fieldset.field.choices",
      { onchange: () => void save() },
      h("legend.field-label", label),
      choices,
      h("span.field-hint", hint),
    );
  clear(
    pane,
    h("p.pane-intro", "选择后立即生效并保存。"),
    group("主题", themes, "“跟随系统”随系统的浅色、深色外观切换。应用的菜单和系统对话框也会一起切换。"),
    group(
      "译文字体",
      fonts,
      "阅读器中的译文和导出的译文 PDF 都使用这种字体。换字体后，已经生成的 PDF 保持原样；在阅读器工具栏「导出 PDF」时，用其他字体生成的 PDF 会按新字体重新生成。",
    ),
    h(
      "div.field",
      h("span.field-label", "阅读"),
      h("label.check", linkPreview, " 悬停预览链接"),
      h("span.field-hint", "鼠标停留在论文中的引用、图表、章节、公式等内部链接上时，弹出目标位置预览；点击预览窗可跳转。"),
      h("label.check", autoNoteHighlight, " 划线自动记入笔记"),
      h("span.field-hint", "在原文或译文上新增、编辑或删除划线与批注时，自动同步到该论文的笔记（notes.md）中「## 摘录」小节。"),
    ),
  );
  return { dirty: () => false, save: async () => (await saving, true) };
}

// ------------------------------------------------------------- library

const size = (n: number) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : `${(n / (1 << 20)).toFixed(1)} MB`);

async function libraryPane(pane: HTMLElement, token: number) {
  const [loc, cliInitial] = await Promise.all([
    run(() => LibraryService.location()),
    SettingsService.cliStatus().catch(() => null),
  ]);
  if (!loc || pane.dataset.tab !== "library" || pane.dataset.renderToken !== String(token)) return;
  const status = h("span.field-hint");
  const buttons: HTMLButtonElement[] = [];
  const button = (label: string, fn: () => void, primary = false) => {
    const b: HTMLButtonElement = h(primary ? "button.primary" : "button", { onclick: fn }, label);
    buttons.push(b);
    return b;
  };
  const change = async (fn: () => Promise<LocationChange>) => {
    for (const b of buttons) b.disabled = true;
    const off = events.libraryMoving.on((m) => {
      const pct = m.total ? Math.floor((100 * m.done) / m.total) : 100;
      status.textContent = `正在复制并校验… ${pct}%（${size(m.done)} / ${size(m.total)}）`;
    });
    try {
      const r = await fn();
      if (r.result === "moved") toast("文库已移到新位置", "success");
      if (r.result === "switched") {
        // Another library: its papers replace the list.
        libraryGeneration.set(libraryGeneration.value + 1);
        const [list, noteRecord, cats, colors] = await Promise.all([
          LibraryService.list(),
          NotesService.noteTexts(),
          LibraryService.categories(),
          LibraryService.tagColors(),
        ]);
        setPapers(list);
        setAllNoteTexts(noteRecord);
        openPaperId.set(null);
        // Refresh folder-local metadata immediately, before the next render.
        categories.set(cats);
        tagColors.set(colors ?? {});
        setLibraryView({ tags: [] });
        // Its finished translations without their PDF get one.
        papers.value.forEach(ensureAll);
        toast("已切换到所选文件夹中的文库", "success");
      }
      if (r.result) settings.set(await SettingsService.get());
    } catch (err) {
      toast(errorMessage(err), "error", 9000);
    } finally {
      off();
      if (pane.dataset.tab === "library" && pane.dataset.renderToken === String(token)) void libraryPane(pane, token);
    }
  };
  const cliBox = h("div.field");
  const renderCLI = (cli: CLIStatus | null) => {
    if (!cli) {
      clear(cliBox);
      return;
    }
    const installBtn: HTMLButtonElement = h(
      "button",
      {
        disabled: !cli.available,
        onclick: async () => {
          installBtn.disabled = true;
          const next = await run(() => SettingsService.installCLI());
          if (next) {
            renderCLI(next);
            toast(
              next.inPath
                ? `已安装命令行工具到 ${next.linkPath}`
                : `已安装命令行工具到 ${next.linkPath}，请将其所在目录加入 PATH`,
              next.inPath ? "success" : "info",
              next.inPath ? 3500 : 7000,
            );
          } else {
            installBtn.disabled = !cli.available;
          }
        },
      },
      cli.installed ? "重新安装命令行工具" : "安装命令行工具",
    );
    const stateText = !cli.available
      ? "此版本未内置命令行工具。"
      : cli.installed
        ? `已安装：${cli.linkPath}`
        : `将安装命令行工具到 ${cli.linkPath}，在终端中直接使用 infiarxiv 命令管理文献库。`;
    const pathNotice =
      cli.available && !cli.inPath
        ? h(
            "span.field-hint",
            cli.pathHint
              ? ["提示：命令行工具所在目录不在当前 PATH 中，请将其加入 PATH：", h("code", cli.pathHint)]
              : "提示：命令行工具所在目录不在当前 PATH 中，请手动将其加入系统 PATH。",
          )
        : null;
    clear(
      cliBox,
      h("span.field-label", "命令行工具"),
      h("div.row-tight", installBtn),
      h("span.field-hint", stateText),
      pathNotice,
    );
  };
  renderCLI(cliInitial);
  clear(
    pane,
    h(
      "p.pane-intro",
      "文库文件夹保存论文原文、译文 PDF 和文献索引，每篇论文一个目录，可以整个拷贝到其他电脑或用同步工具同步。对话记录、翻译日志、任务队列和字体缓存保存在应用的数据目录中，不放进文库文件夹。",
    ),
    field("文库位置", h("div.path-box", { title: loc.path }, loc.path), loc.default ? "默认位置，在应用的数据目录中。" : undefined),
    h(
      "div.row-tight",
      button(revealInFileManager(), () => void run(() => LibraryService.revealLibrary())),
      button("更改位置…", () => void change(() => LibraryService.chooseLocation())),
      loc.default ? null : button("恢复默认位置", () => void change(() => LibraryService.resetLocation())),
    ),
    status,
    h(
      "p.field-hint",
      "更改位置时，会把现有内容全部复制到新位置并逐一校验，无误后才切换过去并删除原位置的文件；中途出错则保持原位置不变。选择的文件夹里已有文库时，会直接切换到那个文库，当前文库保留在原处。",
    ),
    cliBox,
  );
}

// ---------------------------------------------------------------- sync

const intervals: [number, string][] = [
  [0, "不定时同步"],
  [10, "每 10 分钟"],
  [15, "每 15 分钟"],
  [30, "每 30 分钟"],
  [60, "每小时"],
  [120, "每 2 小时"],
];

/** syncStatusView renders how syncing goes. */
function syncStatusView(box: HTMLElement, s: SyncInfo) {
  const time = (iso: string) => `${relTime(iso)}（${new Date(iso).toLocaleString("zh-CN", { hour12: false })}）`;
  clear(
    box,
    s.running
      ? h(
          "div.row-tight",
          h("span.spinner"),
          s.total ? `正在同步… ${s.done} / ${s.total}${s.file ? ` · ${s.file}` : ""}` : "正在同步…",
        )
      : null,
    !s.running && s.lastSync ? h("div", `上次同步：${time(s.lastSync)}${s.summary && !s.lastError ? ` · ${s.summary}` : ""}`) : null,
    !s.running && !s.lastSync && !s.lastError ? h("div.muted", "还没有同步过") : null,
    !s.running && s.lastError ? h("div.error", `${s.lastErrorAt ? `${time(s.lastErrorAt)} ` : ""}同步失败：${s.lastError}`) : null,
  );
}

async function syncPane(pane: HTMLElement, ctx: PaneContext, token: number): Promise<PaneForm | undefined> {
  const st = await run(() => SyncService.status());
  if (!st || pane.dataset.tab !== "sync" || pane.dataset.renderToken !== String(token)) return undefined;
  const s = settings.value!.sync;
  const enabled = h("input", { type: "checkbox", checked: s.enabled });
  const url = h("input", { value: s.url, placeholder: "https://dav.jianguoyun.com/dav/", spellcheck: "false" });
  const user = h("input", { value: s.username, placeholder: "账号，如邮箱地址", autocomplete: "off", spellcheck: "false" });
  const pass = h("input", { type: "password", placeholder: s.hasPassword ? "已保存（留空则不修改）" : "密码或应用密码", autocomplete: "off" });
  const folder = h("input", { value: s.folder, placeholder: "InfiArxiv", spellcheck: "false" });
  const onStart = h("input", { type: "checkbox", checked: s.onStart });
  const onQuit = h("input", { type: "checkbox", checked: s.onQuit });
  const choices = intervals.some(([m]) => m === s.interval) ? intervals : [...intervals, [s.interval, `每 ${s.interval} 分钟`] as [number, string]];
  const interval = h("select", choices.map(([m, label]) => h("option", { value: String(m), selected: m === s.interval }, label)));
  const tracker = new Tracker(() => readControls({ enabled, url, user, pass, folder, onStart, onQuit, interval }));
  const testOut = h("div.test-out");
  const statusBox = h("div.sync-status");
  const syncAuto = h(
    "div.sync-auto",
    h("label.check", onStart, " 启动时同步"),
    h("label.check", onQuit, " 退出前同步"),
    interval,
  );
  const autoOptions = () => {
    const off = !enabled.checked;
    for (const el of [onStart, onQuit, interval]) el.disabled = off;
    syncAuto.classList.toggle("disabled", off);
  };
  enabled.addEventListener("change", autoOptions);
  autoOptions();
  const syncBtn: HTMLButtonElement = h("button", { onclick: () => void syncNow() }, icon("refresh", 14), "立即同步");
  const cancelBtn: HTMLButtonElement = h("button", { onclick: () => void run(() => SyncService.cancel()) }, "停止");

  const form = (): SyncSettings => ({
    enabled: enabled.checked,
    url: url.value.trim(),
    username: user.value.trim(),
    folder: folder.value.trim(),
    hasPassword: false,
    onStart: onStart.checked,
    onQuit: onQuit.checked,
    interval: Number(interval.value) || 0,
  });
  const show = (info: SyncInfo) => {
    syncStatusView(statusBox, info);
    syncBtn.disabled = info.running;
    cancelBtn.hidden = !info.running;
  };
  const off = events.syncStatus.on((info) => {
    if (pane.dataset.tab !== "sync" || pane.dataset.renderToken !== String(token) || !pane.isConnected) return off();
    show(info);
  });
  ctx.registerCleanup?.(off);
  show(st);

  const save = async (quiet = false) => {
    const saved = await run(() => SyncService.save(form(), pass.value, false));
    if (!saved) return false;
    pass.value = "";
    pass.placeholder = saved.hasPassword ? "已保存（留空则不修改）" : "密码或应用密码";
    tracker.reset();
    ctx.changed();
    await reload();
    if (!quiet) toast("同步设置已保存", "success");
    return true;
  };
  const syncNow = async () => {
    if (!form().url) return toast("请先填写 WebDAV 地址");
    if (!(await save(true))) return;
    syncBtn.disabled = true;
    try {
      const info = await SyncService.syncNow();
      show(info);
      toast(info.summary || "同步完成", "success");
    } catch (err) {
      toast(`同步失败：${errorMessage(err)}`, "error", 9000);
      show(await SyncService.status());
    }
  };

  const clearPassword = async () => {
    if (!(await confirmDialog("清除密码", `清除保存在钥匙串中的 WebDAV 密码？${tracker.dirty ? "同步设置中的其他修改会一并保存。" : ""}`, "清除", true))) return;
    const saved = await run(() => SyncService.save(form(), "", true));
    if (!saved) return;
    pass.value = "";
    pass.placeholder = "密码或应用密码";
    clearBtn?.remove();
    tracker.reset();
    ctx.changed();
    await reload();
    toast("已清除密码", "success");
  };
  const clearBtn = s.hasPassword ? h("button", { onclick: () => void clearPassword() }, "清除密码") : null;

  clear(
    pane,
    h(
      "p.pane-intro",
      "通过 WebDAV（如坚果云、Nextcloud、群晖）同步文库文件夹，在多台电脑之间共享论文、译文 PDF 和文献索引。对话记录、设置、翻译任务和日志不会同步。",
    ),
    field("WebDAV 地址", url, "坚果云填 https://dav.jianguoyun.com/dav/；Nextcloud 一般是 https://域名/remote.php/dav/files/用户名/。"),
    h("div.grid2", field("用户名", user), secretField("密码", pass, "密码", "保存在系统钥匙串中，不会写入设置文件。坚果云请使用“账户信息 → 安全选项”中生成的应用密码。")),
    field("远端文件夹", folder, "文库存放在 WebDAV 中的这个文件夹里，不存在时会自动创建。多台电脑填同一个文件夹即可共享。"),
    h(
      "div.test-box",
      h(
        "div.row-tight",
        h("button", { onclick: async () => {
          clear(testOut, h("span.spinner"), " 正在连接…");
          try {
            const msg = await SyncService.test(form(), pass.value);
            clear(testOut, h("span.ok", icon("check", 14), ` ${msg}`));
          } catch (err) {
            clear(testOut, h("span.error", errorMessage(err)));
          }
        } }, "测试连接"),
        clearBtn,
      ),
      testOut,
    ),
    h("label.check", enabled, " 自动同步"),
    syncAuto,
    h("span.field-hint", "坚果云等服务限制了每段时间内的请求次数，文库很大时不要把定时同步设得太频繁。未修改的文件不会重复上传或下载。"),
    h("div.field", h("span.field-label", "同步状态"), statusBox),
    h(
      "p.field-hint",
      "两台电脑改了同一篇论文的不同内容时，以较新的为准，译文按语言合并；同一个文件在两边都改过时，保留较新的版本，另一份以“（冲突 …）”为名保存在论文目录里。在一台电脑上删除的论文，同步后在其他电脑上也会删除。",
    ),
    h("div.actions", syncBtn, cancelBtn, h("div.spacer"), unsavedNote(), h("button.primary", { onclick: () => void save() }, "保存")),
  );
  return { dirty: () => tracker.dirty, save: () => save() };
}
