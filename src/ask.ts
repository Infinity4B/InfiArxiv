// The assistant panel: questions about selected passages, with their
// threads.
import { Channel } from "mygo-runtime";
import { Generation, WaitTicker, excerpt, failedQuestion, placeholder, quickActions, shownText, upsertThread, type Question, type QuickAction } from "./askflow";
import { renderMarkdown } from "./markdown";
import { wait } from "./mdblocks";
import { StreamingMarkdown } from "./mdstream";
import { openModelMenu, type ModelChoice } from "./modelpick";
import { AssistantService, SettingsService, type Conversation, type Request, type Selection, type Thread, type Turn } from "./mygo";
import { formatAssistantNote } from "./noteslogic";
import { withShortcut } from "./shortcuts";
import { settings } from "./state";
import { texNode } from "./texmeta";
import { clear, confirmDialog, errorMessage, h, icon, iconButton, isIME, modal, relTime, run, setText, toast, usageText } from "./ui";

interface Draft {
  selection: Selection;
}

/** The answer being generated, while its thread is open or not. */
interface Live {
  thread: Thread;
  /** text is the answer so far. */
  text: string;
  /** el is the element showing it while its thread is shown. */
  el: HTMLElement | null;
  view: StreamingMarkdown;
  /** thinking is the reasoning the model showed before its answer, if it
   * does; it is not saved. */
  thinking: string;
  /** thinkEl is the folded reasoning shown while its thread is shown, and
   * thinkBody its text. */
  thinkEl: HTMLDetailsElement | null;
  thinkBody: HTMLElement | null;
  /** wait counts the wait for the first token, until it comes or the answer
   * ends; waitEl shows it. */
  wait: WaitTicker;
  waitEl: HTMLElement | null;
}

/** How often, at most, an answer streaming in is shown again, in ms. */
const streamInterval = 60;
/** How close to the end of the conversation, in px, still is at its end. */
const nearEnd = 32;

export class AssistantPanel {
  readonly el: HTMLElement;
  private body: HTMLElement;
  private input: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  private quote: HTMLElement;
  private paperId: string | null = null;
  /** Generation of paper changes, used to discard stale async UI work. */
  private paperSeq = 0;
  private orphanSeq = 0;
  private threads: Thread[] = [];
  private current: Thread | null = null;
  private draft: Draft | null = null;
  private showList = false;
  /** The answer being generated; see Generation for what stops it. */
  private gen = new Generation();
  private live: Live | null = null;
  /** Whether the conversation keeps to its end as the answer grows: until
   * the user scrolls up to read, and again once they are back at the end. */
  private follow = true;
  private lastTop = 0;
  private toEnd: HTMLButtonElement;
  /** Why the last first question failed before its thread was saved. */
  private draftError: string | null = null;
  private closeModelMenu: (() => void) | null = null;
  private leaving: Promise<void> | null = null;
  /** Conversations of papers no longer in the library, listed while no
   * paper is open. */
  private orphans: Conversation[] = [];
  /** The deleted paper whose conversations are shown, if any. */
  private orphan: Conversation | null = null;
  /** Page the reader shows, for questions without a selection. */
  currentPage = 1;
  currentView: "original" | "translated" = "original";
  /** The selection whose card shows all of it, by its text. */
  private unfolded: string | null = null;
  /** Called to show the panel when a question about a selection begins. */
  onShow: (() => void) | null = null;
  /** Called to show page of paper paperId in the reader, from a
   * conversation's selection card. */
  onJump: ((paperId: string, page: number) => void) | null = null;
  /** Called with how many deleted papers have conversations, as that
   * becomes known. */
  onOrphans: ((count: number) => void) | null = null;
  /** Called when the user saves an assistant answer to the paper's notes. */
  onSaveToNote: ((paperId: string, markdown: string) => void) | null = null;

  constructor() {
    this.body = h("div.ask-body", { onscroll: () => this.scrolled() });
    this.toEnd = h(
      "button.ask-to-end",
      { type: "button", hidden: true, title: "回到底部，继续跟随回答", onclick: () => this.backToEnd() },
      icon("chevronDown", 14),
      "回到底部",
    );
    this.quote = h("div.ask-quote");
    this.input = h("textarea.ask-input", {
      rows: 2,
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter" && !e.shiftKey && !isIME(e)) {
          e.preventDefault();
          void this.send();
        }
      },
      oninput: () => this.autosize(),
    });
    this.sendBtn = h("button.send-btn", { title: "发送", onclick: () => (this.gen.active ? this.stop() : void this.send()) }, icon("send"));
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
          iconButton("plus", withShortcut("新对话", "newChat"), () => void this.newThread()),
        ),
      ),
      h("div.ask-scroll", this.body, this.toEnd),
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
        disabled: this.gen.active,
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
    const seq = ++this.paperSeq;
    this.orphanSeq++;
    this.closeModelMenu?.();
    await this.leave();
    if (seq !== this.paperSeq) return;
    this.paperId = id;
    this.orphan = null;
    this.current = null;
    this.draft = null;
    this.draftError = null;
    this.threads = [];
    this.showList = false;
    this.render();
    if (!id) {
      await this.loadOrphans();
      return;
    }
    const ts = await run(() => AssistantService.threads(id));
    if (seq !== this.paperSeq || this.paperId !== id || !ts) return;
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
    this.setOrphans(list);
  }

  private setOrphans(list: Conversation[]) {
    this.orphans = list;
    this.onOrphans?.(list.length);
    this.render();
  }

  /** showOrphans shows the panel, listing the conversations of deleted
   * papers; it does nothing while a paper of the library is open. */
  showOrphans() {
    if (this.paperId && !this.orphan) return;
    this.onShow?.();
    if (this.orphan) return void this.closeOrphan();
    this.showList = true;
    this.render();
  }

  /** openOrphan shows the conversations of a deleted paper. */
  private async openOrphan(c: Conversation) {
    const seq = ++this.orphanSeq;
    const ts = await run(() => AssistantService.threads(c.paperId));
    if (seq !== this.orphanSeq || !ts || (this.paperId && !this.orphan)) return;
    this.paperId = c.paperId;
    this.orphan = c;
    this.threads = ts;
    this.current = null;
    this.draft = null;
    this.draftError = null;
    this.showList = true;
    this.render();
  }

  private async closeOrphan() {
    await this.leave();
    this.paperId = null;
    this.orphan = null;
    this.threads = [];
    this.current = null;
    this.showList = true;
    this.render();
    void this.loadOrphans();
  }

  /**
   * leave stops the answer being generated, if any, before the panel leaves
   * its thread, and says so; it settles once the answer is saved in its
   * thread.
   */
  private async leave() {
    if (this.leaving) return this.leaving;
    if (!this.gen.active) return;
    toast("已停止正在生成的回答，已生成的部分保留在原对话中");
    this.leaving = this.gen.stop().then(() => undefined).finally(() => (this.leaving = null));
    await this.leaving;
  }

  async newThread() {
    const seq = this.paperSeq;
    await this.leave();
    if (seq !== this.paperSeq) return;
    this.current = null;
    this.draft = null;
    this.draftError = null;
    this.showList = false;
    this.render();
    this.input.focus();
  }

  /** askAbout starts a thread on a selection, asking what action asks if
   * given. */
  async askAbout(selection: Selection, action?: QuickAction) {
    this.onShow?.();
    const paperId = this.paperId;
    const seq = this.paperSeq;
    await this.leave();
    if (paperId !== this.paperId || seq !== this.paperSeq) return;
    this.current = null;
    this.draft = { selection };
    this.draftError = null;
    this.showList = false;
    this.render();
    if (action) this.quick(action);
    else this.input.focus();
  }

  /** openThread shows a thread of the list. */
  private async openThread(t: Thread) {
    const paperId = this.paperId;
    const seq = this.paperSeq;
    if (this.gen.thread !== t) await this.leave();
    if (paperId !== this.paperId || seq !== this.paperSeq) return;
    this.current = this.threads.find((x) => x.id === t.id) ?? t;
    this.draft = null;
    this.showList = false;
    this.render();
  }

  /** deleteThread asks, then deletes a thread; it leaves the list only once
   * it is gone. */
  private async deleteThread(t: Thread) {
    const paperId = this.paperId;
    if (!paperId) return;
    const q = t.turns[0] ? shownText(t.turns[0]) : "";
    const ok = await confirmDialog("删除对话", `删除这个对话？删除后无法恢复。\n\n“${q.length > 80 ? q.slice(0, 80) + "…" : q}”`, "删除", true);
    if (!ok || this.paperId !== paperId) return;
    // Its answer would save it again once stopped: stop it first.
    if (this.gen.thread?.id === t.id) await this.leave();
    const deleted = await run(async () => {
      await AssistantService.deleteThread(paperId, t.id);
      return true;
    });
    if (!deleted || this.paperId !== paperId) return;
    this.threads = this.threads.filter((x) => x.id !== t.id);
    if (this.current?.id === t.id) this.current = null;
    this.render();
  }

  private selectionForRequest(): Selection {
    if (this.current) return this.current.selection;
    if (this.draft) return this.draft.selection;
    return { text: "", page: this.currentPage, view: this.currentView, before: "", after: "" };
  }

  private request(question: string, label?: string): Request {
    return {
      paperId: this.paperId ?? "",
      threadId: this.current?.id ?? "",
      selection: this.selectionForRequest(),
      question,
      label,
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
    void this.gen.stop();
  }

  /** quick asks what a quick action asks about the selection. */
  private quick(action: QuickAction) {
    void this.send(action.ask(settings.value?.translation.targetLanguage || "zh-Hans"));
  }

  /** retry asks the open thread's failed question again, in place of its
   * failed answer. */
  private retry() {
    const q = this.current && failedQuestion(this.current.turns);
    if (q) void this.send({ question: q.content, label: q.label }, true);
  }

  /** send asks q, or the question typed. retry asks it again in place of
   * the open thread's failed answer to it. */
  async send(q?: Question, retry = false) {
    const question = (q?.question ?? this.input.value).trim();
    const label = q?.label?.trim() || undefined;
    if (!question || this.gen.active) return;
    if (!this.paperId) return toast("先打开一篇论文");
    // A deleted paper's text is gone: its threads can go on, but none start.
    if (this.orphan && !this.current) return toast("这篇论文已不在文献库中，只能继续已有的对话");
    // A retry matches the question asked, not the label shown for it.
    retry &&= !!this.current && failedQuestion(this.current.turns)?.content === question;
    const req: Request = { ...this.request(question, label), retry };
    if (!retry) {
      this.input.value = "";
      this.autosize();
    }
    this.draftError = null;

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
    // A retry shows the question once, with the new answer.
    const kept = retry ? thread.turns.slice(0, -2) : thread.turns;
    thread.turns = [...kept, { role: "user", content: question, label, at: new Date().toISOString() }];
    this.current = thread;
    this.draft = null;
    const live: Live = {
      thread,
      text: "",
      el: null,
      view: new StreamingMarkdown(),
      thinking: "",
      thinkEl: null,
      thinkBody: null,
      // Only the answer still being the one shown may be written to.
      wait: new WaitTicker((text) => {
        if (this.live === live && live.waitEl?.isConnected) setText(live.waitEl, "textContent", text);
      }),
      waitEl: null,
    };
    live.wait.start();
    this.live = live;
    this.render();

    // The answer is shown again at most once an interval, rendering only
    // its block being written (see StreamingMarkdown).
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last = 0;
    const show = () => {
      timer = null;
      last = performance.now();
      if (this.live !== live || !live.el?.isConnected) return;
      live.view.update(live.text);
      this.showThinking(live);
      this.keepToEnd();
    };
    const ch = new Channel<string>((delta) => {
      if (!delta) return;
      this.endWait(live);
      live.text += delta;
      timer ??= setTimeout(show, wait(performance.now(), last, streamInterval));
    });
    // The reasoning is plain text in a folded box, set as a whole at the
    // same pace as the answer, not rendered as Markdown.
    const thinking = new Channel<string>((delta) => {
      if (!delta) return;
      live.thinking += delta;
      timer ??= setTimeout(show, wait(performance.now(), last, streamInterval));
    });
    // Closing the answer's channel stops the call; the reasoning's goes with it.
    const both = {
      close() {
        ch.close();
        thinking.close();
      },
    };
    const paperId = this.paperId;
    const shown = thread.turns.length;
    const done = this.gen.run(thread, both, AssistantService.ask(req, ch, thinking), (o) => {
      if (timer) clearTimeout(timer);
      this.endWait(live);
      if (this.live === live) this.live = null;
      this.updateSend();
      if (this.paperId !== paperId) return;
      if (o.thread) {
        // A failed answer is saved with its error, which the thread shows.
        this.threads = upsertThread(this.threads, o.thread);
        if (this.current === thread) this.current = o.thread;
      } else if (thread.id) {
        // Not saved: show the failure where the answer would be, to retry.
        thread.turns = [...thread.turns, { role: "assistant", content: live.text, error: errorMessage(o.error), at: new Date().toISOString() }];
      } else if (this.current === thread) {
        // No thread was made: back to the question, to fix and send again.
        this.current = null;
        this.draft = { selection: req.selection };
        this.draftError = errorMessage(o.error);
        // A quick action's question is not the user's to edit: its button
        // is there again.
        if (!label && !this.input.value.trim()) this.input.value = question;
        this.autosize();
      }
      if (!this.settle(live, shown)) this.render(true);
    });
    this.updateSend();
    await done;
  }

  /** endWait ends the wait for live's first token, whatever ended it: the
   * token, an error, or a stop. */
  private endWait(live: Live) {
    live.wait.stop();
    live.waitEl?.remove();
    live.waitEl = null;
  }

  /** thinkingBox makes the folded box showing live's reasoning. */
  private thinkingBox(live: Live) {
    const body = h("div.ask-think-body");
    const box = h("details.ask-think", h("summary", "思考过程"), body) as HTMLDetailsElement;
    // A folded box is not written to: it is filled once opened.
    box.addEventListener("toggle", () => this.showThinking(live));
    live.thinkEl = box;
    live.thinkBody = body;
  }

  /** showThinking shows the reasoning so far in its box, made on the
   * first of it, when the box is open. */
  private showThinking(live: Live) {
    if (!live.thinking || this.live !== live || !live.el?.isConnected) return;
    if (!live.thinkEl) {
      this.thinkingBox(live);
      live.el.prepend(live.thinkEl!);
    }
    if (live.thinkEl!.open) setText(live.thinkBody!, "textContent", live.thinking);
  }

  private updateSend() {
    const busy = this.gen.active;
    clear(this.sendBtn, icon(busy ? "stop" : "send"));
    this.sendBtn.title = busy ? "停止" : "发送";
    this.sendBtn.classList.toggle("stop", busy);
    this.renderMeta();
  }

  /**
   * settle shows the answer live showed, now that it has ended, in place of
   * it when the conversation is still shown as it was, with shown turns
   * before the answer: what is read or selected in it stays. It reports
   * whether it could.
   */
  private settle(live: Live, shown: number): boolean {
    const t = this.current;
    const turn = t?.turns.at(-1);
    if (!t || !turn || this.showList || !live.el?.isConnected || turn.role !== "assistant" || t.turns.length !== shown + 1) return false;
    live.el.classList.remove("streaming");
    live.view.finish(turn.content || "");
    live.el.append(...this.answerEnd(t, turn, t.turns.length - 1));
    this.keepToEnd();
    return true;
  }

  private scrollToEnd() {
    this.body.scrollTop = this.body.scrollHeight;
  }

  /** backToEnd scrolls to the end of the conversation, to follow the
   * answer again. */
  private backToEnd() {
    this.follow = true;
    this.keepToEnd();
  }

  /** keepToEnd scrolls to the end of the conversation if it follows the
   * answer, and shows the button back to it if not. */
  private keepToEnd() {
    if (this.follow) this.scrollToEnd();
    this.toEnd.hidden = this.follow || !this.live?.el?.isConnected;
  }

  /** scrolled follows the answer again at the end of the conversation, and
   * stops when the user scrolls up from it. */
  private scrolled() {
    const b = this.body;
    const top = b.scrollTop;
    const gap = b.scrollHeight - top - b.clientHeight;
    // At the very end, as when an answer shrinks; scrolling up, the user
    // reads back; scrolling down near the end, they are back.
    if (gap <= 1) this.follow = true;
    else if (top < this.lastTop - 1) this.follow = false;
    else if (gap <= nearEnd) this.follow = true;
    this.lastTop = top;
    this.toEnd.hidden = this.follow || !this.live?.el?.isConnected;
  }

  /** render shows the panel again; keep keeps the conversation where it
   * was scrolled to, not at its end, unless it follows the answer. */
  private render(keep = false) {
    const top = this.body.scrollTop;
    const conversation = this.renderBody();
    const o = this.orphan;
    if (o) {
      this.body.prepend(
        h(
          "div.orphan-bar",
          h("span", "“", texNode(o.title || o.paperId), "”已从文献库删除，对话仍然保留。"),
          h("button.link", { onclick: () => void this.closeOrphan() }, "返回"),
        ),
      );
    }
    if (!conversation) {
      this.toEnd.hidden = true;
      return;
    }
    if (!keep) this.follow = true;
    else if (!this.follow) this.body.scrollTop = top;
    this.keepToEnd();
  }

  /** renderBody shows what the panel shows, and reports whether that is a
   * conversation. */
  private renderBody(): boolean {
    this.renderQuote();
    this.renderMeta();
    this.input.placeholder = placeholder({
      paper: !!this.paperId,
      deleted: !!this.orphan,
      thread: !!this.current,
      selection: !!this.draft?.selection.text,
    });
    if (!this.paperId) {
      if (this.showList) {
        this.renderOrphans();
        return false;
      }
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
      return false;
    }
    if (this.showList || (this.orphan && !this.current)) {
      this.renderList();
      return false;
    }
    if (!this.current) {
      clear(
        this.body,
        h(
          "div.ask-empty",
          icon("sparkles", 28),
          h("p", this.draft ? "针对划选内容提问，或选择下方的快捷操作。" : "在 PDF 中划选一段文字，点击浮出的按钮提问。"),
          h("p.muted", "助手会带上论文的标题、摘要、正文以及划选处的前后文和所在章节。"),
          this.draftError ? h("div.msg-error.draft-error", icon("alert", 14), h("span", this.draftError)) : null,
          this.draft
            ? h(
                "div.quick-grid",
                quickActions.map((a) => h("button.chip", { onclick: () => this.quick(a) }, icon(a.icon), a.label)),
              )
            : this.threads.length
              ? h("button.link", { onclick: () => ((this.showList = true), this.render()) }, `查看 ${this.threads.length} 个历史对话`)
              : null,
        ),
      );
      return false;
    }
    const t = this.current;
    const live = this.live?.thread === t ? this.live : null;
    if (live) {
      const md = h("div.md");
      live.el = h("div.msg.assistant.streaming", md);
      live.view.mount(md);
      live.view.update(live.text);
      live.waitEl = live.wait.running ? h("div.ask-wait", live.wait.text) : null;
      live.thinkEl = live.thinkBody = null;
      if (live.thinking) this.thinkingBox(live);
      live.el.prepend(...[live.thinkEl, live.waitEl].filter((x) => x !== null));
    }
    clear(
      this.body,
      t.selection.text ? this.selectionCard(t.selection) : null,
      h(
        "div.msgs",
        t.turns.map((turn, i) =>
          turn.role === "user"
            ? h("div.msg.user", { title: turn.label ? turn.content : undefined }, shownText(turn))
            : h(
                "div.msg.assistant",
                (() => {
                  const md = h("div.md");
                  md.innerHTML = renderMarkdown(turn.content || "");
                  return md;
                })(),
                ...this.answerEnd(t, turn, i),
              ),
        ),
        live?.el,
      ),
    );
    return true;
  }

  /** answerEnd is what follows the i-th turn of t, an answer: its error,
   * to retry if it is the last, and its foot. */
  private answerEnd(t: Thread, turn: Turn, i: number): HTMLElement[] {
    const canRetry = !this.gen.active && i === t.turns.length - 1 && failedQuestion(t.turns) !== null;
    const error = turn.error
      ? h(
          "div.msg-error",
          icon("alert", 14),
          h("span", turn.error),
          canRetry ? h("button.link.retry", { title: "重新发送这个问题", onclick: () => this.retry() }, icon("refresh", 13), "重试") : null,
        )
      : null;
    return [error, this.answerFoot(t, turn, i)].filter((e): e is HTMLDivElement => e !== null);
  }

  /** answerFoot is the line under an answer: its model and usage, with
   * save-to-notes and copy buttons at the end of the same line. */
  private answerFoot(t: Thread, turn: Turn, i: number) {
    const usage = [turn.model, usageText(turn.usage)].filter(Boolean).join(" · ");
    if (!usage && !turn.content) return null;
    const canSave = !!turn.content && !!this.paperId && !this.orphan && !!this.onSaveToNote;
    return h(
      "div.msg-foot",
      h("span.msg-usage", usage),
      canSave
        ? iconButton("note", "保存到笔记", () => {
            const paperId = this.paperId;
            if (!paperId) return;
            const prev = i > 0 ? t.turns[i - 1] : undefined;
            const q = prev?.role === "user" ? shownText(prev) : "";
            const md = formatAssistantNote(q, turn.content, paperId, t.selection.page);
            this.onSaveToNote?.(paperId, md);
          })
        : null,
      turn.content
        ? iconButton("copy", "复制", () => {
            void navigator.clipboard.writeText(turn.content);
            toast("已复制");
          })
        : null,
    );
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
                this.setOrphans(this.orphans.filter((x) => x.paperId !== c.paperId));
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
            { onclick: () => void this.openThread(t) },
            h("div.thread-q", t.turns[0] ? shownText(t.turns[0]) : ""),
            t.selection.text ? h("div.thread-sel", `“${t.selection.text.slice(0, 80)}”`) : null,
            h(
              "div.thread-meta",
              h("span", `第 ${t.selection.page} 页 · ${relTime(t.updatedAt)}`),
              iconButton("trash", "删除对话", (e) => {
                e.stopPropagation();
                void this.deleteThread(t);
              }),
            ),
          ),
        ),
      ),
    );
  }

  /** selectionCard shows the selection a thread is about: the start of a
   * long one, which unfolds to show all of it. */
  private selectionCard(sel: Selection) {
    const place = `第 ${sel.page} 页 · ${sel.view === "translated" ? "译文" : "原文"}`;
    // A deleted paper is not in the reader to go back to.
    const paperId = this.paperId;
    const onJump = this.onJump;
    const jump = paperId && onJump && !this.orphan ? () => onJump(paperId, sel.page) : null;
    const meta = h(
      "div.sel-meta",
      jump ? h("button.link.sel-page", { type: "button", title: `在阅读器中跳到第 ${sel.page} 页`, onclick: jump }, place) : place,
    );
    const start = excerpt(sel.text);
    if (start === null) return h("div.sel-card", meta, h("div.sel-text", sel.text));
    const text = h("div.sel-text#ask-sel-text");
    const toggle: HTMLButtonElement = h("button.link.sel-toggle", {
      type: "button",
      "aria-controls": "ask-sel-text",
      onclick: () => show(toggle.getAttribute("aria-expanded") !== "true"),
    });
    // In place, not by rendering again: the conversation stays where it is.
    const show = (all: boolean) => {
      this.unfolded = all ? sel.text : null;
      text.textContent = all ? sel.text : start;
      toggle.textContent = all ? "收起" : `展开全文（${Array.from(sel.text).length.toLocaleString()} 字）`;
      toggle.setAttribute("aria-expanded", String(all));
    };
    show(this.unfolded === sel.text);
    return h("div.sel-card", meta, text, toggle);
  }
}
