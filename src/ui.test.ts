import { describe, expect, it } from "vitest";
import { isIME } from "./ui";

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
