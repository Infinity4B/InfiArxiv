import { describe, expect, it, vi } from "vitest";

// A stand-in for KaTeX, to read the structure around its boxes: one box,
// or for a formula with = in it, KaTeX's own shape with a box on each side.
const box = (s: string) => `<span class="katex-base"><span class="mord">${s}</span></span>`;
vi.mock("katex", () => ({
  default: {
    renderToString: (src: string) =>
      src.includes("=")
        ? `<span class="katex"><span class="katex-html" aria-hidden="true">${src.split("=").map(box).join("")}</span></span>`
        : `<k>${src}</k>`,
  },
}));
const { measure, pickSamplePage, renderInline, samplePageKey } = await import("./overlay");
const { Overlay } = await import("./overlay");
const { translationFont } = await import("./appearance");
const { fitLeading } = await import("./fit");
const { luminance } = await import("./backdrop");
const { markLinks, matchLinks } = await import("./links");
type PageLink = import("./links").PageLink;

describe("renderInline", () => {
  it("keeps a formula with the brackets and stop around it", () => {
    expect(renderInline("称为重击者（$H_2$）。$H_2$ 为摆脱")).toBe(
      `称为重击者<span class="tr-nobr">（<k>H_2</k>）。</span><span class="tr-nobr"><k>H_2</k></span> 为摆脱`,
    );
  });

  it("keeps the letters a formula goes on", () => {
    expect(renderInline("水是 H$_2$O，对吧")).toBe(`水是 <span class="tr-nobr">H<k>_2</k>O，</span>对吧`);
  });

  it("leaves a formula between spaces or Chinese characters on its own", () => {
    expect(renderInline("设 $x$ 为输入，记作$y$即可")).toBe(
      `设 <span class="tr-nobr"><k>x</k></span> 为输入，记作<span class="tr-nobr"><k>y</k></span>即可`,
    );
  });

  it("keeps bold, across the edge of the bold span", () => {
    expect(renderInline("<b>重击者（$H_2$</b>）：是")).toBe(
      `<strong>重击者</strong><span class="tr-nobr"><strong>（</strong><strong><k>H_2</k></strong>）：</span>是`,
    );
    expect(renderInline("<b>主要结果</b>：好")).toBe(`<strong>主要结果</strong>：好`);
    // KaTeX inside <b> stays inside <strong> so CSS bold inheritance applies.
    expect(renderInline("<b>结论 $a=b$</b>：好")).toBe(
      `<strong>结论 </strong><span class="tr-nobr"><strong><span class="katex"><span class="katex-html" aria-hidden="true">${box("a")}` +
        `<span class="tr-wrap">${box("b")}</span></span></span></strong>：</span>好`,
    );
  });

  it("escapes text, in and out of the span", () => {
    expect(renderInline(`a<c & "d" ($x$)>`)).toBe(`a&lt;c &amp; "d" <span class="tr-nobr">(<k>x</k>)&gt;</span>`.replace(`"d"`, "&quot;d&quot;"));
  });

  it("puts adjacent formulas in one span", () => {
    expect(renderInline("值 $a$$b$。")).toBe(`值 <span class="tr-nobr"><k>a</k><k>b</k>。</span>`);
  });

  it("lets a formula break between its boxes, but not before the first", () => {
    expect(renderInline("（$a=b=c$）")).toBe(
      `<span class="tr-nobr">（<span class="katex"><span class="katex-html" aria-hidden="true">${box("a")}` +
        `<span class="tr-wrap">${box("b")}${box("c")}</span></span></span>）</span>`,
    );
  });

  it("sets italics in <em>, inside bold, and around a formula", () => {
    expect(renderInline("<i>重击者</i>：是")).toBe(`<em>重击者</em>：是`);
    expect(renderInline("<b><i>问题二：</i>次数？</b>")).toBe(`<strong><em>问题二：</em></strong><strong>次数？</strong>`);
    expect(renderInline("<i>称为重击者（$H_2$）</i>。")).toBe(
      `<em>称为重击者</em><span class="tr-nobr"><em>（</em><em><k>H_2</k></em><em>）</em>。</span>`,
    );
    // Unpaired tags never show.
    expect(renderInline("<i>没有闭合</b>")).toBe("没有闭合");
  });

  it("leaves text without formulas alone", () => {
    expect(renderInline("没有公式，<b>粗体</b>。")).toBe("没有公式，<strong>粗体</strong>。");
  });

  it("sets linked words as links, in their bold, and on both sides of a formula's group", () => {
    const link = (i: number, t: string) => `<span class="tr-link" data-link="${i}">${t}</span>`;
    const span = (text: string, words: string, link: number) => ({ start: text.indexOf(words), end: text.indexOf(words) + words.length, link });
    const text = "受 [38] 启发，见<b>附录 D</b>。";
    expect(renderInline(markLinks(text, [span(text, "38", 0), span(text, "附录 D", 1)]))).toBe(
      `受 [${link(0, "38")}] 启发，见<strong>${link(1, "附录 D")}</strong>。`,
    );
    // The number goes into the formula's unbreakable group, 图 does not.
    const fig = "见图 2$x$。";
    expect(renderInline(markLinks(fig, [span(fig, "图 2", 0)]))).toBe(
      `见${link(0, "图 ")}<span class="tr-nobr">${link(0, "2")}<k>x</k>。</span>`,
    );
  });

  it("draws the box the original draws around a link, in its colour and width", () => {
    const at = (text: string, words: string, link: number) => ({ start: text.indexOf(words), end: text.indexOf(words) + words.length, link });
    const pl = (box?: PageLink["box"]): PageLink => ({ rect: { x: 0, y: 0, w: 1, h: 1 }, text: "", label: "", pre: "", post: "", ...(box ? { box } : {}) });
    const links = [pl({ color: [0, 255, 0], width: 1, style: "solid" }), pl()];
    const text = "受 [38] 启发，见附录 D。";
    expect(renderInline(markLinks(text, [at(text, "38", 0), at(text, "附录 D", 1)]), links)).toBe(
      `受 [<span class="tr-link boxed solid" data-link="0" style="--link-color: rgb(0 255 0); --link-width: 1px">38</span>] 启发，` +
        // Without a box, as before.
        `见<span class="tr-link" data-link="1">附录 D</span>。`,
    );
  });

  it("underlines in <u>, inside bold and around italics, and across a formula's glue", () => {
    expect(renderInline("<i><u>小缓存的稀疏性</u></i>：我们")).toBe(`<u><em>小缓存的稀疏性</em></u>：我们`);
    expect(renderInline("<b><u>都有</u>粗</b>")).toBe(`<strong><u>都有</u></strong><strong>粗</strong>`);
    // The glue keeps the underline of what it takes, on both sides.
    expect(renderInline("<u>称为重击者（$H_2$）</u>。")).toBe(
      `<u>称为重击者</u><span class="tr-nobr"><u>（</u><u><k>H_2</k></u><u>）</u>。</span>`,
    );
    expect(renderInline("水是 <u>H</u>$_2$O，对吧")).toBe(`水是 <span class="tr-nobr"><u>H</u><k>_2</k>O，</span>对吧`);
  });

  it("sets a citation by authors and year as one link, its names' and its year's", () => {
    // hyperref links Carion et al and (2025 apart, to one reference: the
    // reader sets the whole citation as the names' link, in the links' blue.
    const pl = (words: string, label: string, pre: string, post: string): PageLink => ({ rect: { x: 0, y: 0, w: 1, h: 1 }, dest: "cite.carion2025sam", text: words, label, pre, post });
    const links = [pl("Carion et al", "Carion", "use SAM3 ", " et al. (2025) to ground"), pl("(2025", "2025", "use SAM3 Carion et al. (", ") to ground")];
    const text = "使用 SAM3（Carion 等人，2025）来定位。";
    expect(renderInline(markLinks(text, matchLinks(text, links)), links)).toBe(`使用 SAM3（<span class="tr-link" data-link="0">Carion 等人，2025</span>）来定位。`);
  });

  it("keeps a link's box inside an underline", () => {
    const at = (text: string, words: string, link: number) => ({ start: text.indexOf(words), end: text.indexOf(words) + words.length, link });
    const pl: PageLink = { rect: { x: 0, y: 0, w: 1, h: 1 }, text: "", label: "", pre: "", post: "", box: { color: [0, 255, 0], width: 1, style: "solid" } };
    const text = "<u>见附录 D 的证明</u>。";
    expect(renderInline(markLinks(text, [at(text, "附录 D", 0)]), [pl])).toBe(
      `<u>见<span class="tr-link boxed solid" data-link="0" style="--link-color: rgb(0 255 0); --link-width: 1px">附录 D</span> 的证明</u>。`,
    );
  });

  it("links a footnote's mark, a formula, and nothing else of its group", () => {
    const text = "组合问题$^{1}$。此外 $x$";
    const at = text.indexOf("$^{1}$");
    expect(renderInline(markLinks(text, [{ start: at, end: at + 6, link: 0 }]))).toBe(
      `组合问题<span class="tr-nobr"><span class="tr-link" data-link="0"><k>^{1}</k></span>。</span>此外 <span class="tr-nobr"><k>x</k></span>`,
    );
  });

  it("keeps explicit line breaks and inserts <wbr> after /, . and @ in URLs and e-mails", () => {
    const text = "日期：2026年6月18日\n作者邮箱：hwl@umd.edu\n项目主页：https://guava-harness.github.io\n代码：https://github.com/hdacnw/guava-release";
    expect(renderInline(text)).toBe(
      "日期：2026年6月18日\n" +
        "作者邮箱：hwl@<wbr>umd.<wbr>edu\n" +
        "项目主页：https://guava-<wbr>harness.<wbr>github.<wbr>io\n" +
        "代码：https://github.<wbr>com/<wbr>hdacnw/<wbr>guava-<wbr>release",
    );
    // Decimals and abbreviations stay whole, and linked URLs still carry <wbr>.
    const url = "见 https://example.com/a/b（版本 3.14，e.g. 测试）。";
    const start = url.indexOf("https://");
    const end = url.indexOf("（");
    expect(renderInline(markLinks(url, [{ start, end, link: 0 }]))).toBe(
      `见 <span class="tr-link" data-link="0">https://example.<wbr>com/<wbr>a/<wbr>b</span>（版本 3.14，e.g. 测试）。`,
    );
  });

  it("glues prefix superscripts and footnote markers to the following text, not mid-line operators", () => {
    // LaTeX prefix superscripts (with or without a space).
    expect(renderInline("$^{1}$马里兰大学\n$^{3}$ 滑铁卢大学\n$^{6}$Amazon FAR")).toBe(
      `<span class="tr-nobr"><k>^{1}</k>马</span>里兰大学\n` +
        `<span class="tr-nobr"><k>^{3}</k> 滑</span>铁卢大学\n` +
        `<span class="tr-nobr"><k>^{6}</k>Amazon</span> FAR`,
    );
    // Unicode superscripts and footnote symbols.
    expect(renderInline("¹马里兰大学 ³滑铁卢大学\n∗ 共同第一作者\n*Co-first Authors")).toBe(
      `<span class="tr-nobr">¹马</span>里兰大学 <span class="tr-nobr">³滑</span>铁卢大学\n` +
        `<span class="tr-nobr">∗ 共</span>同第一作者\n` +
        `<span class="tr-nobr">*Co-first</span> Authors`,
    );
    // Suffix Unicode superscript stays with the CJK character before it.
    expect(renderInline("组合问题¹，以及 a ∗ b 与 2 * 3")).toBe(
      `组合问<span class="tr-nobr">题¹</span>，以及 a ∗ b 与 2 * 3`,
    );
  });
});

it("unsubscribes from the translation font when disposed", () => {
  translationFont.set("songti");
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const overlay = new Overlay(() => null);
  const refit = vi.spyOn(overlay as any, "refit");
  translationFont.set("heiti");
  expect(refit).toHaveBeenCalledTimes(1);
  refit.mockClear();
  overlay.dispose();
  translationFont.set("songti");
  expect(refit).not.toHaveBeenCalled();
  translationFont.set("songti");
  vi.unstubAllGlobals();
});

describe("renderInline: code and colours", () => {
  it("sets code in a monospaced span, with no formula in it, and colours in the original's colour and at night its inverse", () => {
    expect(renderInline("<code>a $b$ c</code>")).toBe(`<code class="tr-code">a $b$ c</code>`);
    const html = renderInline("见 <code><c=#70ad47>grasp()</c></code>");
    const night = /--c-night: rgb\((\d+) (\d+) (\d+)\)/.exec(html)!.slice(1).map(Number) as [number, number, number];
    expect(html).toBe(`见 <span class="tr-c" style="--c: rgb(112 173 71); --c-night: rgb(${night.join(" ")})"><code class="tr-code">grasp()</code></span>`);
    // Green still, and light enough to read on the dark page.
    expect(night[1]).toBeGreaterThan(night[0]);
    expect(night[1]).toBeGreaterThan(night[2]);
    expect(luminance(night)).toBeGreaterThanOrEqual(0.3);
    // At night, as the page's canvas: the green stays green, a darker one,
    // as the paper turns black.
    expect(renderInline("<c=#c00000>红</c>")).toContain("--c: rgb(192 0 0); --c-night: rgb(");
  });

  it("keeps plain-ink links in body ink and coloured links in their original colour", () => {
    const at = (text: string, words: string, link: number) => ({ start: text.indexOf(words), end: text.indexOf(words) + words.length, link });
    const pl = (color?: string): PageLink => ({ rect: { x: 0, y: 0, w: 1, h: 1 }, text: "", label: "", pre: "", post: "", ...(color !== undefined ? { color } : {}) });
    const links = [pl(""), pl("#6b80d6"), pl()];
    const text = "见（Kim, Finn, and Liang 2025）、主页与图 1。";
    const html = renderInline(
      markLinks(text, [at(text, "Kim, Finn, and Liang 2025", 0), at(text, "主页", 1), at(text, "图 1", 2)]),
      links,
    );
    expect(html).toContain(`<span class="tr-link plain" data-link="0">Kim, Finn, and Liang 2025</span>`);
    expect(html).toMatch(/<span class="tr-link colored" data-link="1" style="--c: rgb\(107 128 214\); --c-night: rgb\(\d+ \d+ \d+\)">主页<\/span>/);
    expect(html).toContain(`<span class="tr-link" data-link="2">图 1</span>`);
  });

  it("renders a URL inside <code> matched by matchLinks as a clickable .tr-link inside .tr-code (#224)", () => {
    const link: PageLink = {
      id: "188R",
      rect: { x: 167.54, y: 630.44, w: 276.96, h: 10.52 },
      url: "https://anonymous.4open.science/w/realtimewam/",
      text: "https://anonymous.4open.science/w/realtimewam/.",
      label: "https",
      pre: "Project page: ",
      post: "://anonymous.4open.science/w/realtimewam/.",
    };
    const text = "项目主页：<code>https://anonymous.4open.science/w/realtimewam/</code>。";
    const marked = markLinks(text, matchLinks(text, [link]));
    expect(renderInline(marked, [link])).toBe(
      `项目主页：<code class="tr-code"><span class="tr-link" data-link="0">https://anonymous.<wbr>4open.<wbr>science/<wbr>w/<wbr>realtimewam/</span></code>。`,
    );
  });

  it("marks dropped bleed annotations on .annotationLayer with .tr-bleed via syncCovered (#224)", async () => {
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const mkAnnot = (id: string) => {
      const classes = new Set<string>();
      return {
        dataset: { annotationId: id },
        classList: {
          toggle: (c: string, on?: boolean) => (on ? classes.add(c) : classes.delete(c)),
          remove: (c: string) => classes.delete(c),
          has: (c: string) => classes.has(c),
        },
        querySelector: () => null,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
      };
    };
    const keepEl = mkAnnot("195R");
    const bleedFootEl = mkAnnot("200R");
    const bleedPageNoEl = mkAnnot("202R");
    const annots = [keepEl, bleedFootEl, bleedPageNoEl];
    const div = {
      isConnected: true,
      querySelector: (sel: string) => (sel.includes(".linkAnnotation") ? annots[0] : null),
      querySelectorAll: (sel: string) => (sel.includes(".linkAnnotation") ? annots : []),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 612, height: 792 }),
    } as unknown as HTMLElement;
    const dropped: PageLink[] = [
      { id: "200R", rect: { x: 107, y: 711.29, w: 397.99, h: 11.61 }, dest: "cite.yuan2026fastwam", text: "∗Work", label: "Work", pre: "", post: "" },
      { id: "202R", rect: { x: 107, y: 750.38, w: 397.99, h: 13.95 }, dest: "cite.yuan2026fastwam", text: "1arXiv", label: "1arXiv", pre: "", post: "" },
    ];
    const overlay = new Overlay(() => div, {
      of: async () => [],
      dropped: async () => dropped,
      follow: () => {},
    });
    overlay.syncCovered(1, div);
    await Promise.resolve();
    await Promise.resolve();
    expect(keepEl.classList.has("tr-bleed")).toBe(false);
    expect(bleedFootEl.classList.has("tr-bleed")).toBe(true);
    expect(bleedPageNoEl.classList.has("tr-bleed")).toBe(true);
    overlay.dispose();
    vi.unstubAllGlobals();
  });
});

describe("measure (#152)", () => {
  type FakeEl = { clientHeight: number; scrollHeight: number; clientWidth: number; scrollWidth: number; height: string; fontSize: string };
  const withStyle = <T>(fn: () => T): T => {
    const prev = globalThis.getComputedStyle;
    globalThis.getComputedStyle = ((el: unknown) => {
      const f = el as FakeEl;
      return { height: f.height, fontSize: f.fontSize } as CSSStyleDeclaration;
    }) as typeof getComputedStyle;
    try {
      return fn();
    } finally {
      globalThis.getComputedStyle = prev;
    }
  };
  const fakeEl = (o: FakeEl) => o as unknown as HTMLElement;

  it("uses natural line-box height against maxHeight, ignoring KaTeX subscript scrollHeight overhang", () => {
    withStyle(() => {
      // A block whose line boxes are 81.4px inside a 93px room, while a last-line
      // KaTeX subscript pushes scrollHeight 3px past clientHeight.
      const el = fakeEl({ clientHeight: 81, scrollHeight: 84, clientWidth: 400, scrollWidth: 400, height: "81.4px", fontSize: "20px" });
      expect(measure(el, 93)).toEqual({ tall: false, wide: false });
      // When the natural height genuinely exceeds maxHeight + 1, it is tall.
      expect(measure(el, 80)).toEqual({ tall: true, wide: false });
      // Within the 1px tolerance it still fits.
      expect(measure(el, 80.5)).toEqual({ tall: false, wide: false });
    });
  });

  it("keeps full font scale in fitLeading despite constant subscript scrollHeight overhang at every scale", () => {
    withStyle(() => {
      const maxH = 93;
      const fit = fitLeading((scale, tight) => {
        const fontPx = 20 * scale;
        const linesH = 3 * fontPx * (tight ? 1.15 : 1.32); // 79.2px at scale=1 normal -> fits in 93px
        // Simulate KaTeX subscript adding a constant +3px to scrollHeight at every scale.
        const el = fakeEl({
          clientHeight: Math.round(linesH),
          scrollHeight: Math.round(linesH) + 3,
          clientWidth: 400,
          scrollWidth: 400,
          height: `${linesH}px`,
          fontSize: `${fontPx}px`,
        });
        return measure(el, maxH);
      }, 0.5);
      expect(fit).toEqual({ scale: 1, tight: false, over: false });
    });
  });

  it("still shrinks and marks over when natural line-box height genuinely exceeds maxHeight", () => {
    withStyle(() => {
      const maxH = 60;
      const fit = fitLeading((scale, tight) => {
        const fontPx = 20 * scale;
        const linesH = 3 * fontPx * (tight ? 1.15 : 1.32); // 79.2px normal, 69px tight at 1.0; fits around 0.87
        const el = fakeEl({
          clientHeight: Math.round(linesH),
          scrollHeight: Math.round(linesH) + 3,
          clientWidth: 400,
          scrollWidth: 400,
          height: `${linesH}px`,
          fontSize: `${fontPx}px`,
        });
        return measure(el, maxH);
      }, 0.5);
      expect(fit.tight).toBe(true);
      expect(fit.over).toBe(false);
      expect(fit.scale).toBeGreaterThan(0.85);
      expect(fit.scale).toBeLessThan(0.9);
    });
  });

  it("checks sideways overflow with sideSlack and falls back to scrollHeight when maxHeight is omitted or non-finite", () => {
    withStyle(() => {
      // KaTeX's 2px trailing .vlist-s cell stays within sideSlack.
      const katexSide = fakeEl({ clientHeight: 25, scrollHeight: 28, clientWidth: 200, scrollWidth: 202, height: "25px", fontSize: "20px" });
      expect(measure(katexSide, 28)).toEqual({ tall: false, wide: false });
      // A wide unbreakable formula past sideSlack (max(3, 0.25*20) = 5) is flagged.
      const wide = fakeEl({ clientHeight: 25, scrollHeight: 25, clientWidth: 200, scrollWidth: 210, height: "25px", fontSize: "20px" });
      expect(measure(wide, 28)).toEqual({ tall: false, wide: true });
      // Omitted / NaN maxHeight falls back to scrollHeight > clientHeight + 1.
      expect(measure(katexSide)).toEqual({ tall: true, wide: false });
      expect(measure(katexSide, Number.NaN)).toEqual({ tall: true, wide: false });
    });
  });
});

describe("backdrop sampling key and priority (#165)", () => {
  it("deduplicates by sorted stripped block IDs, night state and drawn state", () => {
    expect(samplePageKey(new Set([5, 2, 9]), false, true)).toBe(samplePageKey(new Set([9, 5, 2]), false, true));
    expect(samplePageKey(undefined, false, true)).toBe(samplePageKey(new Set(), false, true));
    // Changing stripped set, night mode, or drawn confirmation changes the key.
    expect(samplePageKey(new Set([2, 5]), false, true)).not.toBe(samplePageKey(new Set([2, 5, 9]), false, true));
    expect(samplePageKey(new Set([2, 5]), false, true)).not.toBe(samplePageKey(new Set([2, 5]), true, true));
    expect(samplePageKey(new Set([2, 5]), false, false)).not.toBe(samplePageKey(new Set([2, 5]), false, true));
  });

  it("prioritizes visible pages closest to viewport centre over off-screen pages", () => {
    expect(pickSamplePage([], 0, 800)).toBeNull();
    // Viewport [0, 800], centre 400:
    // page 1 is off-screen above [-900, -100], page 2 is partially visible [-100, 300] (mid 100, dist 300),
    // page 3 is centred [310, 710] (mid 510, dist 110), page 4 is off-screen below [900, 1700].
    expect(
      pickSamplePage(
        [
          { page: 1, top: -900, bottom: -100, sized: true },
          { page: 2, top: -100, bottom: 300, sized: true },
          { page: 3, top: 310, bottom: 710, sized: true },
          { page: 4, top: 900, bottom: 1700, sized: true },
        ],
        0,
        800,
      ),
    ).toBe(3);
    // When no candidate is visible, pick the sized off-screen page nearest the viewport centre.
    expect(
      pickSamplePage(
        [
          { page: 1, top: -2000, bottom: -1200, sized: true },
          { page: 5, top: 900, bottom: 1700, sized: true },
          { page: 6, top: 0, bottom: 0, sized: false },
        ],
        0,
        800,
      ),
    ).toBe(5);
  });
});
