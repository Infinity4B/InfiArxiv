import { describe, expect, it } from "vitest";
import { estimateText, isIME, relTime, setStyle, setText } from "./ui";

describe("isIME", () => {
  it("treats keys pressed while composing as the input method's", () => {
    expect(isIME({ isComposing: true, keyCode: 229 })).toBe(true);
    expect(isIME({ isComposing: true, keyCode: 13 })).toBe(true);
  });

  it("catches WebKit's Enter or Esc that arrives after compositionend", () => {
    // Safari and WKWebView: isComposing is already false, keyCode is 229.
    expect(isIME({ isComposing: false, keyCode: 229 })).toBe(true);
  });

  it("lets plain Enter and Esc through", () => {
    expect(isIME({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isIME({ isComposing: false, keyCode: 27 })).toBe(false);
  });
});

describe("setText", () => {
  it("writes only a changed value", () => {
    let writes = 0;
    let text = "a";
    const el = {
      title: "",
      get textContent() {
        return text;
      },
      set textContent(v: string) {
        writes++;
        text = v;
      },
    };
    setText(el, "textContent", "a");
    expect(writes).toBe(0);
    setText(el, "textContent", "b");
    expect([writes, text]).toEqual([1, "b"]);
    setText(el, "title", "t");
    expect(el.title).toBe("t");
  });
});

describe("setStyle", () => {
  it("sets custom properties with setProperty and others as fields", () => {
    const props: Record<string, string> = {};
    const style = { width: "", setProperty: (k: string, v: string) => (props[k] = v) };
    setStyle({ style } as unknown as HTMLElement, { "--swatch": "#dc2626", width: "18px" });
    expect(props).toEqual({ "--swatch": "#dc2626" });
    expect(style.width).toBe("18px");
    expect("--swatch" in style).toBe(false);
  });
});

describe("estimateText", () => {
  const e = { blocks: 120, batches: 8, sourceChars: 90000, inputTokens: 80000, outputTokens: 40000 };

  it("tells the tokens in 万 and the cost in the currency of the price", () => {
    expect(estimateText({ ...e, cost: 0.15, currency: "CNY" })).toBe("预计约 12 万 tokens，约 ¥0.15");
    expect(estimateText({ ...e, cost: 0.034, currency: "USD" })).toBe("预计约 12 万 tokens，约 $0.034");
    expect(estimateText({ ...e, inputTokens: 23000, outputTokens: 11000 })).toBe("预计约 3.4 万 tokens");
    expect(estimateText({ ...e, inputTokens: 6000, outputTokens: 2640 })).toBe("预计约 8,600 tokens");
    expect(estimateText({ ...e, inputTokens: 600, outputTokens: 300 })).toBe("预计约 900 tokens");
  });

  it("leaves the cost out without a price, and says nothing with nothing to translate", () => {
    expect(estimateText(e)).toBe("预计约 12 万 tokens");
    expect(estimateText({ ...e, batches: 0 })).toBe("");
    expect(estimateText(undefined)).toBe("");
  });

  it("tells input and output apart beside the usage", () => {
    expect(estimateText({ ...e, cost: 0.15, currency: "CNY" }, true)).toBe("翻译前预计：输入 80,000 · 输出 40,000 tokens · 费用约 ¥0.15");
    expect(estimateText(e, true)).toBe("翻译前预计：输入 80,000 · 输出 40,000 tokens");
  });
});

describe("relTime", () => {
  const now = new Date(2026, 10, 26, 12, 0, 0).getTime();

  it("shows relative minutes and hours within 24 hours", () => {
    expect(relTime(new Date(now - 30 * 1000).toISOString(), now)).toBe("刚刚");
    expect(relTime(new Date(now - 5 * 60 * 1000).toISOString(), now)).toBe("5 分钟前");
    expect(relTime(new Date(now - 5 * 3600 * 1000).toISOString(), now)).toBe("5 小时前");
    expect(relTime(new Date(now - (23 * 3600 + 59 * 60) * 1000).toISOString(), now)).toBe("23 小时前");
  });

  it("shows zero-padded YYYY-MM-DD at 24 hours or older", () => {
    expect(relTime(new Date(2026, 10, 25, 12, 0, 0).toISOString(), now)).toBe("2026-11-25");
    expect(relTime(new Date(2026, 0, 5, 9, 30, 0).toISOString(), now)).toBe("2026-01-05");
    expect(relTime(new Date(2025, 8, 3, 0, 0, 0).toISOString(), now)).toBe("2025-09-03");
  });

  it("handles empty and invalid inputs", () => {
    expect(relTime(undefined, now)).toBe("");
    expect(relTime("", now)).toBe("");
    expect(relTime("not-a-date", now)).toBe("");
  });
});
