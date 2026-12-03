# Harness 验证工具

可复用的本地验证工具集，全部位于 `scripts/harness/`，只依赖本机已有工具（`node`、`swiftc`、`pdftoppm`、`uv`）。不纳入 `npm run check`（因为依赖本机文库和字体），但不得破坏 `npm run check`。

临时产物统一写入仓库根的 `scratch/`（已 gitignore，且不以 `.` 开头）。

---

## 1. 准备测试副本：`scripts/harness/fixture.sh`

把回归论文（`paper.pdf`、`layout.json`、`translation.*.json`）和导出用字体从 `~/Library/Application Support/InfiArxiv/` 复制到 `scratch/<id>/`，避免改动原件。

```sh
# 复制全部 3 篇默认回归论文（2606.18363、2306.14048、2605.29713）
scripts/harness/fixture.sh

# 只复制指定论文
scripts/harness/fixture.sh 2306.14048
```

输出示例：

```text
fixture 2306.14048 -> scratch/2306.14048
  paper: paper.pdf layout.json translation.zh-Hans.json
  fonts: songtisc-regular.ttf songtisc-bold.ttf symbols0.ttf
```

可通过环境变量 `INFIARXIV_DATA_DIR` 覆盖默认数据目录。

---

## 2. WebKit 阅读器验证：`npm run harness:reader`

用真实的 `PdfView` + `Overlay`（通过专用 Vite 插件 `scripts/harness/reader-vite.config.ts` 将 `src/mygo.ts` 替换为 `mygo-stub.ts`）加载论文目录，在屏幕外的真实 `WKWebView`（`webkit-runner.swift`）里渲染，等待画布绘制、原文字形剥离和 `.tr-block` 字号自适应全部完成后：

- 保存页面截图 `page-<N>.png`（`WKWebView.takeSnapshot`）
- 保存 DOM 检查结果 `page-<N>.json`（每个 `.tr-block` 的位置、字号、行高、`stripped`/`overflow`/`magnify` 状态、文字等）
- 退出时（含出错/中断）自动清理后台 Vite 进程，且绝不占用 `5173` 端口

```sh
npm run harness:reader -- scratch/2306.14048 --page 1 --out scratch/reader-test

# 常用选项
npm run harness:reader -- <paperDir|id> \
  [--page 1] \
  [--out scratch/reader-out] \
  [--mode translated|original|hover] \
  [--font songti|heiti] \
  [--theme light|dark|system] \
  [--lang zh-Hans] \
  [--scale 1.2] \
  [--width 1000] [--height 1300] \
  [--port 15173] \
  [--timeout 30] \
  [--eval "document.querySelectorAll('.tr-block').length"]
```

输出示例：

```json
{
  "paperDir": ".../scratch/2306.14048",
  "page": 1,
  "numPages": 49,
  "scale": 1.2,
  "mode": "translated",
  "font": "songti",
  "theme": "light",
  "language": "zh-Hans",
  "hasCanvas": true,
  "canvasSize": { "w": 1964, "h": 2544 },
  "trLayerFound": true,
  "expectedBlocksOnPage": 6,
  "blockCount": 6,
  "strippedCount": 6,
  "overflowCount": 0,
  "magnifyCount": 0,
  "errors": [],
  "png": ".../scratch/reader-test/page-1.png",
  "json": ".../scratch/reader-test/page-1.json",
  "elapsedMs": 1554
}
```

首次运行会自动用 `swiftc -O` 编译 `scripts/harness/webkit-runner.swift` 并缓存到 `scratch/bin/webkit-runner`，后续运行约 1.5 秒。

---

## 3. PDF 导出验证：`npm run harness:export`

在仓库内直接调用 `src/pdfexport.ts` 导出译文 PDF（以及可选的对照版 PDF），默认优先读取 `<paperDir>/fonts/`，找不到时回退到 `~/Library/Application Support/InfiArxiv/fonts/`。

```sh
npm run harness:export -- scratch/2306.14048 scratch/2306.14048/exported.pdf

# 可选参数
npm run harness:export -- <paperDir> <out.pdf> \
  [--lang zh-Hans] \
  [--fonts <dir>] \
  [--font songti|heiti] \
  [--bilingual scratch/2306.14048/bilingual.pdf] \
  [--title "Title"]
```

输出示例：

```json
{
  "paperDir": ".../scratch/2306.14048",
  "language": "zh-Hans",
  "pages": 49,
  "blocks": 693,
  "translatedBlocks": 549,
  "links": 451,
  "fontsDir": ".../scratch/2306.14048/fonts",
  "fontFamily": "songti",
  "symbols": true,
  "out": ".../scratch/2306.14048/exported.pdf",
  "bytes": 3825354,
  "elapsedMs": 3695
}
```

渲染单页 PNG 检查：

```sh
pdftoppm -png -f 1 -l 1 -r 100 scratch/2306.14048/exported.pdf scratch/2306.14048/export-p1
```

---

## 4. 段落识别回归对比：`scripts/harness/layout-diff.sh`

用 `git archive` 导出 `origin/main`（或 `--base <ref>`）的 `src/` 和 `scripts/layout-dump.ts` 到 `scratch/layout-diff-$$`，分别对基准版本与当前工作树（或 `--head <ref>`）运行 `layout-dump.ts --json`，按页和 block（精确签名 + 空间 IoU 匹配）输出增删改差异。

```sh
# 对比全部 3 篇回归论文（origin/main vs 当前工作树）
scripts/harness/layout-diff.sh

# 对比单篇论文或指定 PDF 路径
scripts/harness/layout-diff.sh 2306.14048

# 指定任意两个 git ref 对比
scripts/harness/layout-diff.sh --base 20bdc27~1 --head 20bdc27 2306.14048
```

输出示例：

```text
Comparing layout: origin/main vs HEAD(worktree)

=== 2306.14048 (origin/main vs HEAD(worktree)) ===
  version=15 pages=49 blocks=693 chars=125901 refs=144 appendix=407 continued=12
  marks: bold=128 italic=314 underline=3 scripts=85
  identical (693 blocks unchanged)
```

---

## 5. 本地 Mock 模型服务：`npm run harness:mock-llm`

OpenAI 兼容的本地流式（SSE）/ 非流式 HTTP 服务，与 `internal/llm` 和 `internal/engine` 协议一致：将请求里的每个 `<seg id="N">…</seg>` 原样（或加 `--prefix`）回填，并模拟 token `usage`；支持 `--drop` 让指定段落首次漏掉以测试重试逻辑。

```sh
# 放到后台运行，日志写到 scratch/，用完按 PID 关掉
npm run harness:mock-llm -- --port 18080 --prefix "[译] " >scratch/mock-llm.log 2>&1 &
MOCK_PID=$!

# 等待就绪
for i in $(seq 1 30); do
  curl -sf http://127.0.0.1:18080/health >/dev/null && break
  sleep 0.2
done

# 用完清理
kill "$MOCK_PID"
```

支持的选项与端点：

- 选项：`--port 18080`、`--host 127.0.0.1`、`--prefix <str>`、`--model <id>`、`--chunk-size 64`、`--delay-ms 0`、`--drop 3,7`（指定段落首次丢弃）、`--quiet`
- 端点：`GET /health`、`GET /v1/models`（`/models`）、`POST /v1/chat/completions`（`/chat/completions`）

---

## 6. 滚动性能基准：`npm run harness:scroll`

在屏幕外真实 `WKWebView`（`webkit-runner.swift`）里按 `src/reader.ts` 的接线方式挂载 `PdfView` 和 `Overlay`（并排模式挂左右两个 `PdfView` + `Overlay`，单栏模式挂单个），逐帧滚动指定帧数，输出帧耗时分位数（`p50`/`p90`/`p95`/`p99`/`max`）、长帧数（`>33ms`、`>50ms`），以及包装 `PdfView.prototype`、`Overlay.prototype` 和 `CanvasRenderingContext2D.getImageData` 统计出的各方法累计耗时。

```sh
# 并排模式，每帧滚 40px，共 300 帧（默认 --input wheel）
npm run harness:scroll -- scratch/2306.14048 --mode split --step 40 --frames 300

# 常用选项
npm run harness:scroll -- <paperDir|id> \
  [--mode split|original|translated] \
  [--input wheel|scroll] \
  [--step 40] \
  [--frames 300] \
  [--font songti|heiti] \
  [--theme light|dark|system] \
  [--lang zh-Hans] \
  [--scale 1.2] \
  [--width 1400] [--height 900] \
  [--out scratch/scroll-out] \
  [--top 20] \
  [--port 15174] \
  [--timeout 60]
```

说明：
- `--input wheel`（默认）：每帧向驱动侧派发 `WheelEvent`（`deltaMode: 0`）；若事件未被 `preventDefault`，则回退为 `scrollTop += step` 模拟原生滚动。
- `--input scroll`：每帧直接写 `scrollTop += step`，用于测试滚动条拖动、键盘等不经过 `wheel` 的兜底同步路径。
- 完整方法耗时数组写入 `<out>/scroll-<mode>-<input>.json`，标准输出打印前 `--top` 项（默认 20）。

---

## 已知的坑

1. **屏幕外 `WKWebView` 的遮挡检测**：窗口移到屏幕外后，WebKit 默认暂停 `requestAnimationFrame`，pdf.js 不会绘制画布。必须在 **`WKWebView` 实例上**（不是 `NSWindow`）调用私有方法 `_setWindowOcclusionDetectionEnabled:` 传 `NO`，且必须用 Objective-C runtime 的 `method(for:)` + `@convention(c)` 调用（用 KVC `setValue(_:forKey:)` 会直接崩溃）。
2. **`overlay.setVisible(true)` 必须在 `overlay.setDoc(doc)` 之前调用**：否则 `Overlay` 不会为已挂载页面生成 `.tr-block`，也不会在 `PdfView` 绘制前上报 `stripPlan`。
3. **导出脚本必须在仓库内运行**：若将脚本放到 `/tmp` 或仓库外运行，Node 可能从不同路径加载两份 `pdf-lib`，导致 `pdf-lib` 内部的 `instanceof PDFRawStream` 检查失败并报错 `"not a stream"`。
4. **不要使用点开头的临时目录**：`vitest` 默认跳过点开头的目录，因此临时文件和缓存目录一律放在 `scratch/` 下且不以 `.` 开头（如 `scratch/bin/`）。
5. **不要用 headless Chromium `--dump-dom` 验证阅读器**：`--dump-dom` 不会等待 pdf.js worker、canvas 绘制以及 `Overlay` 的多帧字号自适应完成，且排版引擎与本应用的 macOS WebKit 不同；请直接使用 `npm run harness:reader`。
6. **不要在前台阻塞启动常驻进程**：Vite、mock-llm、dev app 都必须后台启动并重定向日志到 `scratch/`，用端口轮询等待就绪，退出前清理 PID；同时避免占用 `5173` 端口（留给 `mygo dev`）。
