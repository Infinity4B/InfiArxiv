// The settings dialog: model services, translation, questions, where the
// library folder is, and syncing it.
import { ensureAll } from "./autopdf";
import {
  LibraryService,
  SettingsService,
  SyncService,
  events,
  type AskSettings,
  type Language,
  type LocationChange,
  type Preset,
  type Provider,
  type SyncInfo,
  type SyncSettings,
  type TranslationSettings,
} from "./mygo";
import { openPaperId, papers, settings } from "./state";
import { clear, errorMessage, h, icon, modal, relTime, run, toast } from "./ui";

type Tab = "providers" | "translation" | "ask" | "library" | "sync";

let presets: Preset[] = [];
let languages: Language[] = [];

async function reload() {
  const s = await SettingsService.get();
  settings.set(s);
  return s;
}

function field(label: string, control: Node, hint?: string) {
  return h("label.field", h("span.field-label", label), control, hint ? h("span.field-hint", hint) : null);
}

export async function openSettings(tab: Tab = "providers") {
  const open = document.querySelector<HTMLElement>(".settings-nav");
  if (open) {
    open.querySelector<HTMLElement>(`[data-tab="${tab}"]`)?.click();
    return;
  }
  if (!presets.length) [presets, languages] = await Promise.all([SettingsService.presets(), SettingsService.languages()]);
  await reload();
  const nav = h("nav.settings-nav");
  const pane = h("div.settings-pane");
  const tabs: [Tab, string, string][] = [
    ["providers", "模型服务", "settings"],
    ["translation", "翻译", "languages"],
    ["ask", "提问", "message"],
    ["library", "文库", "library"],
    ["sync", "同步", "cloud"],
  ];
  const show = (t: Tab) => {
    for (const b of nav.children) b.classList.toggle("active", (b as HTMLElement).dataset.tab === t);
    pane.dataset.tab = t;
    if (t === "providers") providersPane(pane);
    if (t === "translation") translationPane(pane);
    if (t === "ask") askPane(pane);
    if (t === "library") void libraryPane(pane);
    if (t === "sync") void syncPane(pane);
  };
  for (const [t, label, ic] of tabs) nav.appendChild(h("button", { dataset: { tab: t }, onclick: () => show(t) }, icon(ic, 15), label));
  modal("设置", h("div.settings", nav, pane), { width: 860 });
  show(tab);
}

// ----------------------------------------------------------- providers

function providersPane(pane: HTMLElement) {
  const s = settings.value!;
  let editing: Provider | null = s.providers[0] ?? null;
  const list = h("div.provider-list");
  const form = h("div.provider-form");

  const renderList = () => {
    const cur = settings.value!;
    clear(
      list,
      cur.providers.map((p) =>
        h(
          "button.provider-item",
          { class: editing?.id === p.id ? "active" : "", onclick: () => ((editing = p), renderList(), renderForm()) },
          h("div.pi-name", p.name),
          h("div.pi-sub", `${p.format === "anthropic" ? "Anthropic" : "OpenAI"} 格式 · ${p.hasKey ? "已保存 Key" : "无 Key"}`),
        ),
      ),
      h("button.provider-add", { onclick: () => ((editing = null), renderList(), renderForm()) }, icon("plus", 14), "添加服务"),
    );
  };

  const renderForm = () => {
    const p = editing;
    const name = h("input", { value: p?.name ?? "", placeholder: "如：DeepSeek" });
    const format = h(
      "select",
      h("option", { value: "openai", selected: p?.format !== "anthropic" }, "OpenAI（/chat/completions）"),
      h("option", { value: "anthropic", selected: p?.format === "anthropic" }, "Anthropic（/v1/messages）"),
    );
    const base = h("input", { value: p?.baseURL ?? "", placeholder: "https://api.example.com/v1" });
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
        },
      },
      h("option", { value: "" }, "从预设填充…"),
      presets.map((pr, i) => h("option", { value: String(i) }, `${pr.name}${pr.hint ? ` — ${pr.hint}` : ""}`)),
    );
    const testModel = h("input", { placeholder: "测试用模型名，如 deepseek-chat" });
    const testOut = h("div.test-out");
    const models = h("datalist#provider-models");
    testModel.setAttribute("list", "provider-models");

    const save = async () => {
      const saved = await run(() =>
        SettingsService.saveProvider(
          { id: p?.id ?? "", name: name.value, format: format.value, baseURL: base.value, hasKey: false },
          key.value,
          false,
        ),
      );
      if (!saved) return;
      editing = saved;
      await reload();
      toast("已保存", "success");
      renderList();
      renderForm();
    };

    clear(
      form,
      h("h3", p ? "编辑服务" : "添加服务"),
      p ? null : field("预设", preset),
      field("名称", name),
      field("API 格式", format, "OpenAI 格式适用于大多数服务（DeepSeek、Qwen、Kimi、Gemini、OpenRouter、Ollama…）。"),
      field("Base URL", base, format.value === "anthropic" ? "填到域名即可，如 https://api.anthropic.com（也接受以 /v1 结尾）。" : "通常以 /v1 结尾，请求会发到 {Base URL}/chat/completions。"),
      field("API Key", key, "保存在系统钥匙串中，不会写入设置文件。"),
      h(
        "div.actions",
        p ? h("button.danger", { onclick: async () => {
          await run(() => SettingsService.deleteProvider(p.id));
          await reload();
          editing = settings.value!.providers[0] ?? null;
          renderList();
          renderForm();
        } }, "删除") : null,
        p?.hasKey ? h("button", { onclick: async () => {
          await run(() => SettingsService.saveProvider(p, "", true));
          await reload();
          editing = settings.value!.providers.find((x) => x.id === p.id) ?? null;
          renderList();
          renderForm();
        } }, "清除 Key") : null,
        h("div.spacer"),
        h("button.primary", { onclick: save }, "保存"),
      ),
      p
        ? h(
            "div.test-box",
            h("h4", "连接测试"),
            h(
              "div.row",
              testModel,
              models,
              h("button", { onclick: async () => {
                const ids = await run(() => SettingsService.listModels(p.id));
                if (!ids) return;
                clear(models, ids.map((id) => h("option", { value: id })));
                toast(`获取到 ${ids.length} 个模型`, "success");
              } }, "获取模型列表"),
              h("button", { onclick: async () => {
                clear(testOut, h("span.spinner"), " 测试中…");
                try {
                  const reply = await SettingsService.testModel(p.id, testModel.value);
                  clear(testOut, h("span.ok", icon("check", 14), ` 连接成功，模型回复：${reply.slice(0, 80)}`));
                } catch (err) {
                  clear(testOut, h("span.error", errorMessage(err)));
                }
              } }, "测试"),
            ),
            testOut,
          )
        : null,
    );
  };

  clear(pane, h("div.providers", list, form));
  renderList();
  renderForm();
}

function providerSelect(value: string) {
  const s = settings.value!;
  return h(
    "select",
    h("option", { value: "" }, s.providers.length ? "选择服务…" : "请先在“模型服务”中添加"),
    s.providers.map((p) => h("option", { value: p.id, selected: p.id === value }, `${p.name}（${p.format === "anthropic" ? "Anthropic" : "OpenAI"}）`)),
  );
}

/** modelInput is a text input with suggestions fetched from the provider. */
function modelInput(value: string, provider: () => string, id: string) {
  const input = h("input", { value, placeholder: "模型名称" });
  const list = h("datalist", { id });
  input.setAttribute("list", id);
  const fetchBtn = h("button", { onclick: async () => {
    if (!provider()) return toast("请先选择服务");
    const ids = await run(() => SettingsService.listModels(provider()));
    if (!ids) return;
    clear(list, ids.map((m) => h("option", { value: m })));
    toast(`获取到 ${ids.length} 个模型，可在输入框中选择`, "success");
    input.focus();
  } }, "获取列表");
  return { input, el: h("div.row", input, list, fetchBtn) };
}

/** priceField edits what the chosen service's model costs, to estimate the
 * cost of translations and answers. Each model keeps its own price. */
function priceField(prov: HTMLSelectElement, model: HTMLInputElement) {
  const num = (placeholder: string) => h("input", { type: "number", min: 0, step: "any", placeholder });
  const input = num("0");
  const cached = num("同输入");
  const output = num("0");
  const currency = h("select", h("option", { value: "CNY" }, "人民币 ¥"), h("option", { value: "USD" }, "美元 $"));
  const load = () => {
    const p = settings.value!.prices?.[`${prov.value}/${model.value.trim()}`];
    input.value = p?.input ? String(p.input) : "";
    cached.value = p?.cachedInput ? String(p.cachedInput) : "";
    output.value = p?.output ? String(p.output) : "";
    currency.value = p?.currency || "CNY";
  };
  prov.addEventListener("change", load);
  model.addEventListener("input", load);
  load();
  const save = async () => {
    const m = model.value.trim();
    if (!prov.value || !m) return;
    await SettingsService.savePrice(prov.value, m, {
      input: Number(input.value) || 0,
      cachedInput: Number(cached.value) || 0,
      output: Number(output.value) || 0,
      currency: currency.value,
    });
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
  return { el, save };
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

function translationPane(pane: HTMLElement) {
  const t = settings.value!.translation;
  const prov = providerSelect(t.providerId);
  const model = modelInput(t.model, () => prov.value, "tr-models");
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
  const price = priceField(prov, model.input);
  const custom = h("textarea", { rows: 3, placeholder: "例如：术语表 attention → 注意力；token → 词元。译文使用书面语。" }, t.customPrompt);
  const save = async () => {
    const next: TranslationSettings = {
      providerId: prov.value,
      model: model.input.value.trim(),
      thinkingMode: thinking.value,
      sourceLanguage: source.value,
      targetLanguage: target.value,
      batchChars: Number(batch.value) || 6000,
      concurrency: Number(concurrency.value) || 1,
      references: refs.checked,
      customPrompt: custom.value,
    };
    const saved = await run(async () => {
      await SettingsService.saveTranslation(next);
      await price.save();
      return true;
    });
    if (saved) {
      await reload();
      toast("翻译设置已保存", "success");
    }
  };
  clear(
    pane,
    h(
      "p.pane-intro",
      "阅读器识别论文段落后，把多个段落合并成一个请求发给模型，译文直接覆盖在原文对应位置，边翻译边显示（按住 ⌥ 键临时查看原文）。翻译完成后会自动生成译文 PDF，保存在文库文件夹中，也可以另存为译文 PDF 或对照版 PDF。",
    ),
    field("服务", prov),
    field("模型", model.el, "建议选择快速、便宜的非推理模型，如 deepseek-chat、qwen-plus、gpt-4.1-mini、claude-haiku 系列。"),
    price.el,
    field("思考模式", thinking, "“自动匹配”会对已知支持的模型关闭思考，以提高速度、降低成本。"),
    h("div.grid2", field("源语言", source), field("目标语言", target)),
    h(
      "div.grid2",
      field("每个请求的最大字符数", batch, "多个段落合并成一个请求，模型能看到上下文，译文更连贯，请求也少得多。默认 6000。"),
      field("同时进行的请求数", concurrency, "默认 1，一次只发一个请求。服务允许时可调大以加快翻译；遇到限流（429）时调回 1。"),
    ),
    h("label.check", refs, " 翻译参考文献"),
    field("附加要求", custom, "会加入翻译提示词，适合放术语表或风格要求。"),
    h("div.actions", h("div.spacer"), h("button.primary", { onclick: save }, "保存")),
  );
}

// ----------------------------------------------------------------- ask

function askPane(pane: HTMLElement) {
  const a = settings.value!.ask;
  const prov = providerSelect(a.providerId);
  const model = modelInput(a.model, () => prov.value, "ask-models");
  const thinking = thinkingSelect(a.thinkingMode, "service-default");
  const lang = h("input", { value: a.answerLanguage, placeholder: "留空则跟随提问语言，如：简体中文" });
  const ctx = h("input", { type: "number", min: 4000, max: 400000, step: 1000, value: String(a.contextChars) });
  const maxTokens = h("input", { type: "number", min: 256, max: 64000, step: 256, value: String(a.maxTokens) });
  const price = priceField(prov, model.input);
  const custom = h("textarea", { rows: 4, placeholder: "例如：我是该领域的初学者，请多用类比解释。" }, a.customPrompt);
  const save = async () => {
    const next: AskSettings = {
      providerId: prov.value,
      model: model.input.value.trim(),
      thinkingMode: thinking.value,
      answerLanguage: lang.value.trim(),
      contextChars: Number(ctx.value) || 60000,
      maxTokens: Number(maxTokens.value) || 8192,
      customPrompt: custom.value,
    };
    const saved = await run(async () => {
      await SettingsService.saveAsk(next);
      await price.save();
      return true;
    });
    if (saved) {
      await reload();
      toast("提问设置已保存", "success");
    }
  };
  clear(
    pane,
    h("p.pane-intro", "划线提问可以使用与翻译不同的模型。建议选择理解力强的模型，如 claude-sonnet / claude-opus、gpt-5、deepseek-reasoner、qwen-max。"),
    field("服务", prov),
    field("模型", model.el),
    price.el,
    field(
      "思考模式",
      thinking,
      "“服务默认”保留模型的思考，适合需要推理的问题；想更快、更省，可以改为“自动匹配”（对已知模型关闭思考）或直接选一种关闭思考的方式。只对 OpenAI 格式的服务生效。",
    ),
    field("回答语言", lang),
    h(
      "div.grid2",
      field("论文上下文上限（字符）", ctx, "论文正文不超过上限时整篇发送，否则发送首页和划选处附近的页面。60000 字符约合 1.5–2 万 tokens。"),
      field("回答最大 tokens", maxTokens, "包括模型思考用掉的 tokens。思考用完额度、还没写出回答时，会自动加倍重试一次。默认 8192。"),
    ),
    field("附加提示词", custom),
    h("div.actions", h("div.spacer"), h("button.primary", { onclick: save }, "保存")),
  );
}

// ------------------------------------------------------------- library

const size = (n: number) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : `${(n / (1 << 20)).toFixed(1)} MB`);

async function libraryPane(pane: HTMLElement) {
  const loc = await run(() => LibraryService.location());
  if (!loc || pane.dataset.tab !== "library") return;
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
        papers.set(await LibraryService.list());
        openPaperId.set(null);
        // Its finished translations without their PDF get one.
        papers.value.forEach(ensureAll);
        toast("已切换到所选文件夹中的文库", "success");
      }
      if (r.result) settings.set(await SettingsService.get());
    } catch (err) {
      toast(errorMessage(err), "error", 9000);
    } finally {
      off();
      if (pane.dataset.tab === "library") void libraryPane(pane);
    }
  };
  clear(
    pane,
    h(
      "p.pane-intro",
      "文库文件夹保存论文原文、译文 PDF 和文献索引，每篇论文一个目录，可以整个拷贝到其他电脑或用同步工具同步。对话记录、翻译日志、任务队列和字体缓存保存在应用的数据目录中，不放进文库文件夹。",
    ),
    field("文库位置", h("div.path-box", { title: loc.path }, loc.path), loc.default ? "默认位置，在应用的数据目录中。" : undefined),
    h(
      "div.row-tight",
      button("在访达中显示", () => void run(() => LibraryService.revealLibrary())),
      button("更改位置…", () => void change(() => LibraryService.chooseLocation()), true),
      loc.default ? null : button("恢复默认位置", () => void change(() => LibraryService.resetLocation())),
    ),
    status,
    h(
      "p.field-hint",
      "更改位置时，会把现有内容全部复制到新位置并逐一校验，无误后才切换过去并删除原位置的文件；中途出错则保持原位置不变。选择的文件夹里已有文库时，会直接切换到那个文库，当前文库保留在原处。",
    ),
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

async function syncPane(pane: HTMLElement) {
  const st = await run(() => SyncService.status());
  if (!st || pane.dataset.tab !== "sync") return;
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
  const testOut = h("div.test-out");
  const statusBox = h("div.sync-status");
  const autoOptions = () => {
    for (const el of [onStart, onQuit, interval]) el.disabled = !enabled.checked;
  };
  enabled.addEventListener("change", autoOptions);
  autoOptions();
  const syncBtn: HTMLButtonElement = h("button.primary", { onclick: () => void syncNow() }, icon("refresh", 14), "立即同步");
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
    if (pane.dataset.tab !== "sync" || !pane.isConnected) return off();
    show(info);
  });
  show(st);

  const save = async (quiet = false) => {
    const saved = await run(() => SyncService.save(form(), pass.value, false));
    if (!saved) return false;
    pass.value = "";
    pass.placeholder = saved.hasPassword ? "已保存（留空则不修改）" : "密码或应用密码";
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

  clear(
    pane,
    h(
      "p.pane-intro",
      "通过 WebDAV（如坚果云、Nextcloud、群晖）同步文库文件夹，在多台电脑之间共享论文、译文 PDF 和文献索引。对话记录、设置、翻译任务和日志不会同步。",
    ),
    field("WebDAV 地址", url, "坚果云填 https://dav.jianguoyun.com/dav/；Nextcloud 一般是 https://域名/remote.php/dav/files/用户名/。"),
    h("div.grid2", field("用户名", user), field("密码", pass, "保存在系统钥匙串中，不会写入设置文件。坚果云请使用“账户信息 → 安全选项”中生成的应用密码。")),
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
        s.hasPassword ? h("button", { onclick: async () => {
          const saved = await run(() => SyncService.save(form(), "", true));
          if (!saved) return;
          await reload();
          toast("已清除密码", "success");
          void syncPane(pane);
        } }, "清除密码") : null,
      ),
      testOut,
    ),
    h("label.check", enabled, " 自动同步"),
    h(
      "div.sync-auto",
      h("label.check", onStart, " 启动时同步"),
      h("label.check", onQuit, " 退出前同步"),
      interval,
    ),
    h("span.field-hint", "坚果云等服务限制了每段时间内的请求次数，文库很大时不要把定时同步设得太频繁。未修改的文件不会重复上传或下载。"),
    h("div.actions", h("div.spacer"), h("button", { onclick: () => void save() }, "保存"), cancelBtn, syncBtn),
    h("div.field", h("span.field-label", "同步状态"), statusBox),
    h(
      "p.field-hint",
      "两台电脑改了同一篇论文的不同内容时，以较新的为准，译文按语言合并；同一个文件在两边都改过时，保留较新的版本，另一份以“（冲突 …）”为名保存在论文目录里。在一台电脑上删除的论文，同步后在其他电脑上也会删除。",
    ),
  );
}
