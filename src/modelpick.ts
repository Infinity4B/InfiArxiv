// The model picker of the assistant panel: the configured services and the
// models known for each, a search box that also takes any model name, and
// each service's full model list on request.
import { SettingsService, type Settings } from "./mygo";
import { openSettings } from "./opensettings";
import { settings } from "./state";
import { clear, h, icon, isIME, run } from "./ui";
import { menuKey, openLayer } from "./keys";

export interface ModelChoice {
  providerId: string;
  model: string;
}

/** Models fetched from each service this session, by provider ID. */
const fetched = new Map<string, string[]>();

/** knownModels lists a service's models the app already knows of: the
 * question and translation defaults, priced models, extra (such as the
 * threads' models), and the service's list once fetched. */
function knownModels(s: Settings, providerId: string, extra: ModelChoice[]): string[] {
  const out: string[] = [];
  const add = (m: string | undefined) => {
    m = m?.trim();
    if (m && !out.includes(m)) out.push(m);
  };
  if (s.ask.providerId === providerId) add(s.ask.model);
  for (const c of extra) if (c.providerId === providerId) add(c.model);
  if (s.translation.providerId === providerId) add(s.translation.model);
  for (const key of Object.keys(s.prices ?? {})) {
    // Keys are "<provider>/<model>"; provider IDs hold no slash.
    if (key.startsWith(`${providerId}/`)) add(key.slice(providerId.length + 1));
  }
  for (const m of fetched.get(providerId) ?? []) add(m);
  return out;
}

/** How a model menu differs from the assistant panel's. */
export interface ModelMenuOptions {
  /** A provider ID: only this service's models are offered. */
  only?: string;
  /** Whether the menu ends with a link to the settings; the settings' own
   * menus leave it out. */
  foot?: boolean;
  /** Called once the menu has closed, however it closed. */
  onClose?: () => void;
}

/** openModelMenu shows the picker above anchor, or below it where there is
 * no room above, and calls onPick with the chosen model. */
export function openModelMenu(
  anchor: HTMLElement,
  current: ModelChoice | null,
  extra: ModelChoice[],
  onPick: (c: ModelChoice) => void,
  opts: ModelMenuOptions = {},
) {
  const s = settings.value;
  if (!s) return;
  const providers = opts.only ? s.providers.filter((p) => p.id === opts.only) : s.providers;
  const search = h("input.model-search", {
    placeholder: "搜索或输入模型名称…",
    oninput: () => renderList(),
    onkeydown: (e: KeyboardEvent) => {
      if (e.key === "Enter" && !isIME(e)) {
        e.preventDefault();
        list.querySelector<HTMLButtonElement>("button.model-opt")?.click();
      }
    },
  });
  const list = h("div.model-list");
  const loading = new Set<string>();

  const pick = (c: ModelChoice) => {
    close();
    onPick(c);
  };

  const fetchModels = async (providerId: string) => {
    loading.add(providerId);
    renderList();
    const ids = await run(() => SettingsService.listModels(providerId));
    loading.delete(providerId);
    if (ids) fetched.set(providerId, ids);
    if (menu.isConnected) renderList();
  };

  const renderList = () => {
    const q = search.value.trim();
    const ql = q.toLowerCase();
    clear(
      list,
      providers.length === 0 ? h("p.model-empty", "尚未添加模型服务。") : null,
      providers.map((p) => {
        const models = knownModels(s, p.id, extra);
        const shown = ql ? models.filter((m) => m.toLowerCase().includes(ql)) : models;
        const busy = loading.has(p.id);
        return h(
          "div.model-group",
          h(
            "div.model-group-head",
            h("span", p.name),
            h(
              "button.link",
              { disabled: busy, title: "从服务获取全部可用模型", onclick: () => void fetchModels(p.id) },
              busy ? "获取中…" : fetched.has(p.id) ? "刷新列表" : "获取列表",
            ),
          ),
          shown.map((m) => {
            const on = current?.providerId === p.id && current.model === m;
            return h(
              "button.model-opt",
              { class: on ? "active" : "", title: m, onclick: () => pick({ providerId: p.id, model: m }) },
              h("span.model-check", on ? icon("check", 13) : null),
              h("span.model-name", m),
            );
          }),
          // A name typed in the box can be used with any service.
          q && !models.includes(q)
            ? h(
                "button.model-opt.model-custom",
                { title: `用 ${p.name} 的 ${q}`, onclick: () => pick({ providerId: p.id, model: q }) },
                h("span.model-check", icon("plus", 13)),
                h("span.model-name", `使用“${q}”`),
              )
            : null,
          !q && models.length === 0 ? h("p.model-empty", "还没有已知模型，可点击“获取列表”，或在上方输入名称。") : null,
        );
      }),
    );
  };

  const menu = h(
    "div.model-menu",
    search,
    list,
    opts.foot === false
      ? null
      : h(
          "div.model-foot",
          h("button.link", { onclick: () => (close(), void openSettings(s.providers.length ? "ask" : "providers")) }, s.providers.length ? "提问设置与价格…" : "添加模型服务…"),
        ),
  );
  const close = () => {
    if (!menu.isConnected) return;
    menu.remove();
    document.removeEventListener("mousedown", onDown, true);
    offLayer();
    opts.onClose?.();
  };
  const onDown = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node) && !anchor.contains(e.target as Node)) close();
  };
  // ↓ and ↑ go from the search box through the models; Home and End stay
  // the box's while typing. Typing on a model goes back to the box.
  menu.addEventListener("keydown", (e) => {
    // Tab leaves the menu: it closes, and focus goes back to its button, so
    // a dialog's focus trap carries on from there.
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      close();
      anchor.focus();
      return;
    }
    const inSearch = document.activeElement === search;
    if (inSearch && (e.key === "Home" || e.key === "End")) return;
    const opts = [...list.querySelectorAll<HTMLElement>("button.model-opt")];
    if (menuKey(e, opts, () => true)) e.preventDefault();
    else if (!inSearch && opts.includes(document.activeElement as HTMLElement) && !e.metaKey && !e.ctrlKey && (e.key.length === 1 ? e.key !== " " : e.key === "Backspace")) search.focus();
  });
  renderList();
  document.body.appendChild(menu);
  // The composer sits at the bottom of the window: open upwards, unless
  // the anchor is too near the top for the menu, as in the settings.
  const r = anchor.getBoundingClientRect();
  const below = r.top - 6 < menu.offsetHeight + 8 && window.innerHeight - r.bottom > r.top;
  if (below) menu.style.top = `${r.bottom + 6}px`;
  else menu.style.bottom = `${window.innerHeight - r.top + 6}px`;
  // It grows, as lists come in, no further than there is room on its side.
  const room = (below ? window.innerHeight - r.bottom : r.top) - 14;
  menu.style.maxHeight = `${Math.max(160, Math.min(460, window.innerHeight * 0.7, room))}px`;
  menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`;
  document.addEventListener("mousedown", onDown, true);
  const offLayer = openLayer(menu, close, anchor);
  search.focus();
  return close;
}
