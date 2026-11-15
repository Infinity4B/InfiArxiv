// The assistant panel: questions about selected passages, with their
// threads.
import { Channel } from "mygo-runtime";
import { renderMarkdown } from "./markdown";
import { openModelMenu, type ModelChoice } from "./modelpick";
import { AssistantService, SettingsService, type Conversation, type Request, type Selection, type Thread } from "./mygo";
import { settings } from "./state";
import { texNode } from "./texmeta";
import { clear, errorMessage, h, icon, iconButton, isIME, modal, relTime, run, toast, usageText } from "./ui";

export interface QuickAction {
  label: string;
  icon: string;
  question: string;
}

export const quickActions: QuickAction[] = [
  { label: "解释", icon: "sparkles", question: "请解释这段内容的含义，以及它在论文论证中的作用。" },
  { label: "翻译", icon: "languages", question: "请把这段内容准确地翻译成中文，并对关键术语给出简要说明。" },
  { label: "公式", icon: "book", question: "请逐一解释这段中出现的公式、变量和符号在本文中的具体含义。" },
  { label: "总结", icon: "list", question: "用几句话概括这段内容的要点。" },
];

interface Draft {
  selection: Selection;
}

export class AssistantPanel {
  readonly el: HTMLElement;
  private body: HTMLElement;
  private input: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  private quote: HTMLElement;
  private paperId: string | null = null;
  private threads: Thread[] = [];
  private current: Thread | null = null;
  private draft: Draft | null = null;
  private showList = false;
  private channel: Channel<string> | null = null;
  private closeModelMenu: (() => void) | null = null;
  /** Conversations of papers no longer in the library, listed while no
   * paper is open. */
  private orphans: Conversation[] = [];
  /** The deleted paper whose conversations are shown, if any. */
  private orphan: Conversation | null = null;
  /** Page the reader shows, for questions without a selection. */
  currentPage = 1;
  currentView: "original" | "translated" = "original";
  /** Called to show the panel when a question about a selection begins. */
  onShow: (() => void) | null = null;

  constructor() {
    this.body = h("div.ask-body");
    this.quote = h("div.ask-quote");
    this.input = h("textarea.ask-input", {
      rows: 2,
      placeholder: "就划选的内容提问，或直接问关于这篇论文的问题… (Enter 发送，Shift+Enter 换行)",
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter" && !e.shiftKey && !isIME(e)) {
          e.preventDefault();
          void this.send();
        }
      },
      oninput: () => this.autosize(),
    });
    this.sendBtn = h("button.send-btn", { title: "发送", onclick: () => (this.channel ? this.stop() : void this.send()) }, icon("send"));
    this.el = h(
      "aside.ask-panel",
      h(
        "div.ask-head",
        h("div.ask-title", icon("message"), h("span", "论文助手")),
        h(
          "div.ask-actions",
          iconButton("history", "历史对话", () => {
            this.showList = !this.showList;
            this.render();
            if (!this.paperId && this.showList) void this.loadOrphans();
          }),
          iconButton("plus", "新对话", () => this.newThread()),
        ),
      ),
      this.body,
      h("div.ask-composer", this.quote, h("div.ask-row", this.input, this.sendBtn), h("div.ask-meta")),
    );
    settings.on(() => this.renderMeta(), true);
    this.render();
  }

  private autosize() {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight, 180)}px`;
  }

  /**
   * choice is the model the next question goes to: the open thread's, or
   * for a new thread the questions' default, which is the model last
   * picked. Threads saved before they kept a provider, and threads whose
   * provider was removed, use the default, as the backend does.
   */
  private choice(): ModelChoice | null {
    const s = settings.value;
    if (!s) return null;
    const usable = (providerId: string | undefined, model: string | undefined) =>
      !!providerId && !!model?.trim() && s.providers.some((p) => p.id === providerId);
    const t = this.current;
    if (t && usable(t.providerId, t.model)) return { providerId: t.providerId!, model: t.model };
    if (usable(s.ask.providerId, s.ask.model)) return { providerId: s.ask.providerId, model: s.ask.model };
    return null;
  }

  private renderMeta() {
    const meta = this.el.querySelector(".ask-meta");
    if (!meta) return;
    const s = settings.value;
    const c = this.choice();
    const prov = c && s?.providers.find((p) => p.id === c.providerId);
    const btn: HTMLButtonElement = h(
      "button.model-pick",
      {
        title: prov ? `${prov.name} · ${c.model}（点击切换模型）` : "选择提问模型",
        disabled: !!this.channel,
        onclick: () => this.toggleModelMenu(btn),
      },
      prov ? h("span.model-pick-name", h("span.model-pick-prov", prov.name), ` · ${c.model}`) : h("span.warn", "选择提问模型"),
      icon("chevronDown", 12),
    );
    clear(meta, btn, h("button.link", { onclick: () => void this.preview() }, "查看上下文"));
  }

  private toggleModelMenu(anchor: HTMLElement) {
    // The menu closes itself on clicks outside it but not on its button.
    if (document.querySelector(".model-menu")) return this.closeModelMenu?.();
    // Models the paper's threads used are offered too.
    const used = this.threads.filter((t) => t.providerId && t.model).map((t) => ({ providerId: t.providerId!, model: t.model }));
    this.closeModelMenu = openModelMenu(anchor, this.choice(), used, (c) => void this.pickModel(c)) ?? null;
  }

  /**
   * pickModel switches the open thread to c, and makes c the default of
   * new threads (saved in the question settings).
   */
  private async pickModel(c: ModelChoice) {
    if (this.current) {
      // The backend saves the thread's model with its next answer.
      this.current.providerId = c.providerId;
      this.current.model = c.model;
    }
    this.renderMeta();
    const s = settings.value;
    if (s?.ask.providerId === c.providerId && s.ask.model === c.model) return;
    const ok = await run(async () => {
      await SettingsService.saveAskModel(c.providerId, c.model);
      return true;
    });
    if (ok) settings.set(await SettingsService.get());
  }

  async setPaper(id: string | null) {
    if (this.channel) this.stop();
    this.closeModelMenu?.();
    this.paperId = id;
    this.orphan = null;
    this.current = null;
    this.draft = null;
    this.threads = [];
    this.showList = false;
    this.render();
    if (!id) return this.loadOrphans();
    const ts = await run(() => AssistantService.threads(id));
    if (this.paperId !== id || !ts) return;
    this.threads = ts;
    this.render();
  }

  /** refreshOrphans reloads the conversations of deleted papers, which the
   * panel lists while no paper is open. */
  refreshOrphans() {
    if (!this.paperId) void this.loadOrphans();
  }

  private async loadOrphans() {
    const list = await AssistantService.orphans().catch(() => []);
    if (this.paperId && !this.orphan) return;
    this.orphans = list;
    this.render();
  }

  /** openOrphan shows the conversations of a deleted paper. */
  private async openOrphan(c: Conversation) {
    const ts = await run(() => AssistantService.threads(c.paperId));
    if (!ts || (this.paperId && !this.orphan)) return;
    this.paperId = c.paperId;
    this.orphan = c;
    this.threads = ts;
    this.current = null;
    this.draft = null;
    this.showList = true;
    this.render();
  }

  private closeOrphan() {
    if (this.channel) this.stop();
    this.paperId = null;
    this.orphan = null;
    this.threads = [];
    this.current = null;
    this.showList = true;
    this.render();
    void this.loadOrphans();
  }

  newThread() {
    if (this.channel) return;
    this.current = null;
    this.draft = null;
    this.showList = false;
    this.render();
    this.input.focus();
  }

  /** askAbout starts a thread on a selection, sending question if given. */
  askAbout(selection: Selection, question?: string) {
    this.onShow?.();
    if (this.channel) this.stop();
    this.current = null;
    this.draft = { selection };
    this.showList = false;
    this.render();
    if (question) void this.send(question);
    else this.input.focus();
  }

  private selectionForRequest(): Selection {
    if (this.current) return this.current.selection;
    if (this.draft) return this.draft.selection;
    return { text: "", page: this.currentPage, view: this.currentView, before: "", after: "" };
  }

  private request(question: string): Request {
    return {
      paperId: this.paperId ?? "",
      threadId: this.current?.id ?? "",
      selection: this.selectionForRequest(),
      question,
      ...this.choice(),
    };
  }

  private async preview() {
    if (!this.paperId || this.orphan) return toast("先打开一篇论文");
    const q = this.input.value.trim() || "（你的问题）";
    const req = this.request(q);
    if (req.threadId) req.threadId = "";
    if (this.current) req.selection = this.current.selection;
    const p = await run(() => AssistantService.preview(req));
    if (!p) return;
    modal(
      "发送给模型的上下文",
      h(
        "div.preview",
        h("p.muted", `约 ${p.chars.toLocaleString()} 字符。论文正文由阅读器从 PDF 中提取；对话的后续追问会沿用首轮的上下文。`),
        h("h4", "系统提示词"),
        h("pre", p.system),
        h("h4", "首轮用户消息"),
        h("pre", p.prompt),
      ),
      { width: 860 },
    );
  }

  private stop() {
    this.channel?.close();
  }

  async send(text?: string) {
    const question = (text ?? this.input.value).trim();
    if (!question || this.channel) return;
    if (!this.paperId) return toast("先打开一篇论文");
    // A deleted paper's text is gone: its threads can go on, but none start.
    if (this.orphan && !this.current) return toast("这篇论文已不在文献库中，只能继续已有的对话");
    const req = this.request(question);
    this.input.value = "";
    this.autosize();

    // Show the question and an empty answer right away.
    const thread: Thread = this.current ?? {
      id: "",
      paperId: this.paperId,
      selection: req.selection,
      providerId: req.providerId,
      model: req.model ?? "",
      turns: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    thread.turns = [...thread.turns, { role: "user", content: question, at: new Date().toISOString() }];
    this.current = thread;
    this.draft = null;
    this.render();
    const answerEl = h("div.msg.assistant.streaming", h("div.md", h("span.cursor")));
    this.body.querySelector(".msgs")?.appendChild(answerEl);
    this.scrollToEnd();

    let answer = "";
    let pending = false;
    const ch = new Channel<string>((delta) => {
      answer += delta;
      if (!pending) {
        pending = true;
        requestAnimationFrame(() => {
          pending = false;
          const md = answerEl.querySelector(".md")!;
          md.innerHTML = renderMarkdown(answer);
          md.appendChild(h("span.cursor"));
          this.scrollToEnd(true);
        });
      }
    });
    this.channel = ch;
    this.updateSend();
    const paperId = this.paperId;
    try {
      const t = await AssistantService.ask(req, ch);
      if (this.paperId !== paperId) return;
      this.current = t;
      this.threads = [t, ...this.threads.filter((x) => x.id !== t.id)];
    } catch (err) {
      if (this.paperId !== paperId) return;
      thread.turns = [...thread.turns, { role: "assistant", content: answer, error: errorMessage(err), at: new Date().toISOString() }];
      // A failed first question did not create a thread: let it be retried.
      if (!thread.id) {
        this.current = null;
        this.draft = { selection: req.selection };
        this.input.value = question;
        toast(errorMessage(err), "error", 7000);
      }
    } finally {
      this.channel = null;
      this.updateSend();
      if (this.paperId === paperId) this.render();
    }
  }

  private updateSend() {
    clear(this.sendBtn, icon(this.channel ? "stop" : "send"));
    this.sendBtn.title = this.channel ? "停止" : "发送";
    this.sendBtn.classList.toggle("stop", !!this.channel);
    this.renderMeta();
  }

  private scrollToEnd(onlyIfNear = false) {
    const b = this.body;
    if (onlyIfNear && b.scrollHeight - b.scrollTop - b.clientHeight > 160) return;
    b.scrollTop = b.scrollHeight;
  }

  private render() {
    this.renderBody();
    const o = this.orphan;
    if (o) {
      this.body.prepend(
        h(
          "div.orphan-bar",
          h("span", "“", texNode(o.title || o.paperId), "”已从文献库删除，对话仍然保留。"),
          h("button.link", { onclick: () => this.closeOrphan() }, "返回"),
        ),
      );
    }
  }

  private renderBody() {
    this.renderQuote();
    this.renderMeta();
    if (!this.paperId) {
      if (this.showList) return this.renderOrphans();
      clear(
        this.body,
        h(
          "div.ask-empty",
          icon("book", 28),
          h("p", "打开一篇论文后，划选文字即可提问。"),
          this.orphans.length
            ? h("button.link", { onclick: () => ((this.showList = true), this.render()) }, `查看已删除论文的对话（${this.orphans.length} 篇）`)
            : null,
        ),
      );
      return;
    }
    if (this.showList || (this.orphan && !this.current)) return this.renderList();
    if (!this.current) {
      clear(
        this.body,
        h(
          "div.ask-empty",
          icon("sparkles", 28),
          h("p", this.draft ? "针对划选内容提问，或选择下方的快捷操作。" : "在 PDF 中划选一段文字，点击浮出的按钮提问。"),
          h("p.muted", "助手会带上论文的标题、摘要、正文以及划选处的前后文和所在章节。"),
          this.draft
            ? h(
                "div.quick-grid",
                quickActions.map((a) => h("button.chip", { onclick: () => void this.send(a.question) }, icon(a.icon), a.label)),
              )
            : this.threads.length
              ? h("button.link", { onclick: () => ((this.showList = true), this.render()) }, `查看 ${this.threads.length} 个历史对话`)
              : null,
        ),
      );
      return;
    }
    const t = this.current;
    clear(
      this.body,
      t.selection.text ? selectionCard(t.selection) : null,
      h(
        "div.msgs",
        t.turns.map((turn) =>
          turn.role === "user"
            ? h("div.msg.user", turn.content)
            : h(
                "div.msg.assistant",
                (() => {
                  const md = h("div.md");
                  md.innerHTML = renderMarkdown(turn.content || "");
                  return md;
                })(),
                turn.error ? h("div.msg-error", icon("alert", 14), turn.error) : null,
                turn.model || usageText(turn.usage)
                  ? h("div.msg-usage", [turn.model, usageText(turn.usage)].filter(Boolean).join(" · "))
                  : null,
                turn.content
                  ? h(
                      "div.msg-tools",
                      iconButton("copy", "复制", () => {
                        void navigator.clipboard.writeText(turn.content);
                        toast("已复制");
                      }),
                    )
                  : null,
              ),
        ),
      ),
    );
    this.scrollToEnd();
  }

  private renderQuote() {
    const sel = this.draft?.selection;
    if (!sel?.text) {
      clear(this.quote);
      this.quote.hidden = true;
      return;
    }
    this.quote.hidden = false;
    clear(
      this.quote,
      h("div.quote-text", sel.text.length > 220 ? sel.text.slice(0, 220) + "…" : sel.text),
      iconButton("x", "取消引用", () => {
        this.draft = null;
        this.render();
      }),
    );
  }

  private renderOrphans() {
    clear(
      this.body,
      h(
        "div.thread-list",
        h("p.muted.small", "这些论文已从文献库删除，它们的对话仍然保留。重新添加同一篇论文后，对话会回到论文中。"),
        this.orphans.length === 0 ? h("p.muted.pad", "没有已删除论文的对话。") : null,
        this.orphans.map((c) =>
          h(
            "div.thread-item",
            { onclick: () => void this.openOrphan(c) },
            h("div.thread-q", texNode(c.title || c.paperId)),
            h(
              "div.thread-meta",
              h("span", `${c.threads} 个对话 · ${relTime(c.updatedAt)}`),
              iconButton("trash", "删除这些对话", async (e) => {
                e.stopPropagation();
                if (!(await run(() => AssistantService.deleteConversations(c.paperId)))) return;
                this.orphans = this.orphans.filter((x) => x.paperId !== c.paperId);
                this.render();
              }),
            ),
          ),
        ),
      ),
    );
  }

  private renderList() {
    clear(
      this.body,
      h(
        "div.thread-list",
        this.threads.length === 0 ? h("p.muted.pad", "还没有对话。") : null,
        this.threads.map((t) =>
          h(
            "div.thread-item",
            {
              onclick: () => {
                this.current = t;
                this.draft = null;
                this.showList = false;
                this.render();
              },
            },
            h("div.thread-q", t.turns[0]?.content ?? ""),
            t.selection.text ? h("div.thread-sel", `“${t.selection.text.slice(0, 80)}”`) : null,
            h(
              "div.thread-meta",
              h("span", `第 ${t.selection.page} 页 · ${relTime(t.updatedAt)}`),
              iconButton("trash", "删除对话", async (e) => {
                e.stopPropagation();
                if (!this.paperId) return;
                await run(() => AssistantService.deleteThread(this.paperId!, t.id));
                this.threads = this.threads.filter((x) => x.id !== t.id);
                if (this.current?.id === t.id) this.current = null;
                this.render();
              }),
            ),
          ),
        ),
      ),
    );
  }
}

function selectionCard(sel: Selection) {
  return h(
    "div.sel-card",
    h("div.sel-meta", `第 ${sel.page} 页 · ${sel.view === "translated" ? "译文" : "原文"}`),
    h("div.sel-text", sel.text.length > 400 ? sel.text.slice(0, 400) + "…" : sel.text),
  );
}
