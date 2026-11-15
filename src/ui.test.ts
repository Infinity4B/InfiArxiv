import { describe, expect, it } from "vitest";
import { isIME, setText } from "./ui";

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
