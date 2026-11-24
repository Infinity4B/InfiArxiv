# AGENTS.md

模块分工见 README.md「结构」和「翻译引擎」。

## 检查

开 PR 前运行 `npm run check`（mygo generate 无 diff、tsc、vitest、vite build、gofmt、go vet、go test）。pre-push hook 和 CI 也跑它；提交说明以 `wip` 开头的提交跳过 hook，用来随时推送未完成的工作。

## 改动联动

- 段落识别变了：同时改 `src/layout.ts` 的 `LAYOUT_VERSION` 和 `internal/engine/engine.go` 的 `LayoutVersion`（有测试比对两者）。旧版本的 layout 仍要能显示。
- 行内标签（`<b>`、`<code>`、`<c=#hex>` 等）：`src/inline.ts`、`src/links.ts`、`src/waiting.ts`、`internal/engine/inline.go` 一起改。
- `src/stripcanvas.ts` 依赖 pdf.js 的私有内部实现，升级 pdfjs-dist 时要重新验证。

## 读代码

layout.ts、reader.ts、overlay.ts、pdfview.ts、pdfexport.ts 都超过 1000 行。用 grep 定位，再按行号分段读，不要整份 cat。

## 验证

- 临时文件放仓库根的 `scratch/`（已 gitignore）。不要用点开头的目录，vitest 会跳过；不要改 `.git/info/exclude`，所有 worktree 共用它。
- 回归用的论文：2606.18363、2306.14048、2605.29713，在 `~/Library/Application Support/InfiArxiv/library/<id>/`（paper.pdf、layout.json、translation.*.json）。先复制到 `scratch/`，不要改原件。
- 复用的验证工具（准备副本、WebKit 阅读器截图/DOM 检查、PDF 导出、layout 回归对比、本地 mock 模型）见 `scripts/harness/README.md`，不要从零重写。
- `node scripts/layout-dump.ts paper.pdf` 打印识别出的段落。
- 看截图或渲染出的页面：交给用轻量模型（如 Haiku、Flash）的子代理去看，告诉它看什么，再根据它的描述行动；不要用当前模型直接读图片。能用像素数值比较的就不用看图。
- 测试不花用户的 API key，用本地 mock 服务代替模型。
- 不要用合成的鼠标或键盘事件操作应用：用户的窗口通常盖在上面，按键会落到别处。
- 测 dev app：设隔离的 `HOME`（数据在 `$HOME/Library/Application Support/InfiArxiv Dev`），用 `INFIARXIV_DEV_PORT` 换掉 5173 端口，`INFIARXIV_DEBUG_ADDR`（见 README「开发」）执行 JS 和截图。测完关掉。

## Shell

- shell 是 zsh：glob 要加引号（`--include='*.ts'`），或用 `git grep`；变量里的多个路径不会被拆开，给 `git add` 写明路径。
- macOS 没有 `timeout`、`convert`，`date` 不支持 `%N`。图片用 `sips` 或 `pdftoppm`。
- Python 只用 `uv run`。脚本改文件时，JS 的 `replace` 用函数作替换值（`replace(a, () => b)`），否则 `$` 会被解释。

## 作为子任务（delegate）运行时

- 每完成一步就 commit 并 push，额度随时可能用完。
- issue 的每一项都要做。全部做完才写 `Fixes #N`；没做完写 `Refs #N`，并在 PR 里列出剩下的项。
- 提交和 PR 标题用 `type(scope): 中文描述`（CI 会检查 PR 标题）。
- 推送前 rebase 到最新的 origin/main。
- 最后一条消息附上 PR 链接。

## 收尾：重新构建并启动应用

每次完成所有任务之后，重新构建应用并启动：

1. 在主仓库（已合并到 main 的代码）构建，用本机签名证书，避免钥匙串反复弹窗：
   `npm run build -- -sign "InfiDock Local Signing"`
   证书名只在本机存在，不要写进 mygo 配置。
2. 退出正在运行的 InfiArxiv：`osascript -e 'quit app "InfiArxiv"'`
3. 用新构建替换已安装的应用：
   `rm -rf /Applications/InfiArxiv.app && ditto build/darwin-arm64/InfiArxiv.app /Applications/InfiArxiv.app`
4. 启动：`open /Applications/InfiArxiv.app`

作为子任务运行时不做这一步，由主线程在合并后统一构建。
