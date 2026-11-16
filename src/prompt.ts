// Dialogs that ask for a line of text: the names of categories and the
// titles of papers.
import { LibraryService, type LibraryPaper } from "./mygo";
import { upsertPaper } from "./state";
import { h, isIME, modal, run } from "./ui";

/** promptText asks for a line of text, resolving with it trimmed, or null
 * when the dialog is dismissed. Enter submits, unless it picks a candidate
 * of an input method. */
export function promptText(
  title: string,
  opts: { value?: string; okLabel: string; placeholder?: string; maxlength?: number; width?: number },
): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const input = h("input", {
      type: "text",
      value: opts.value ?? "",
      placeholder: opts.placeholder,
      maxlength: opts.maxlength,
      "aria-label": title,
    });
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      close();
      resolve(v);
    };
    const submit = () => {
      const v = input.value.trim();
      if (v) finish(v);
      else input.focus();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !isIME(e)) submit();
    });
    const close = modal(
      title,
      h(
        "div.confirm",
        input,
        h("div.actions", h("button", { onclick: () => finish(null) }, "取消"), h("button.primary", { onclick: submit }, opts.okLabel)),
      ),
      { width: opts.width ?? 380, onClose: () => finish(null) },
    );
    input.focus();
    input.select();
  });
}

/** renamePaper asks for a paper's new title and puts the renamed paper in
 * the library at once; it resolves with it, or undefined when nothing
 * changed. Inline math stays as typed, between dollar signs. */
export async function renamePaper(p: LibraryPaper): Promise<LibraryPaper | undefined> {
  const title = await promptText("重命名论文", {
    value: p.title,
    okLabel: "重命名",
    placeholder: "论文标题",
    maxlength: 500,
    width: 520,
  });
  if (!title || title === p.title) return undefined;
  const updated = await run(() => LibraryService.rename(p.id, title));
  if (updated) upsertPaper(updated);
  return updated;
}
