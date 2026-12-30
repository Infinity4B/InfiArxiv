<img src="assets/icon.svg" width="64" height="64" alt="">

# InfiArxiv

用 Go + [MyGo](https://github.com/egoist/mygo) 编写的 arXiv 论文阅读器：

- **文献库与发现**：首页顶部在「文献库 / 发现」之间切换——文献库提供可折叠的标签栏、元数据表格、多选批量操作与详情面板；发现页支持 arXiv 检索（关键词、作者、arXiv ID/链接、`cat:cs.CL` 等检索语法）并一键下载到本地；也可以导入或拖入本地 PDF。标题栏集成多标签页与快速打开（⌘P）。
- **翻译**：在阅读器中识别论文段落，把多个段落合并成一个请求发给模型，译文覆盖在原文对应位置，边翻译边显示；按住 ⌥ 临时查看原文。阅读器支持原文、译文、并排（同步滚动）。
- **导出 PDF**：把译文写进原 PDF，生成保留版式的译文 PDF（文字可选中、可搜索），或原文页与译文页交替的对照版 PDF。
- **划线提问**：在原文或译文上划选文字，点击浮出的「解释 / 翻译 / 公式 / 总结 / 提问…」，助手会带着组织好的上下文作答，支持追问和历史对话。
- **模型配置**：可添加任意数量的服务，每个服务选择 **OpenAI 格式**（`{base}/chat/completions`）或 **Anthropic 格式**（`{base}/v1/messages`），填 Base URL 和 API Key；**翻译和提问分别选择服务与模型**。
- **同步**：通过 WebDAV（坚果云、Nextcloud、群晖等）在多台电脑之间同步文库文件夹（论文、译文 PDF、文献索引和分类），可在启动时、退出前或定时自动同步。对话记录和设置不同步。
- **命令行与 Agent Skill**：提供 `infiarxiv` 命令行工具与内嵌的 `SKILL.md`，可在终端或由 Claude Code 等 AI Agent 检索、下载、打标签、查看元数据、导出 BibTeX 及在应用中打开论文。

## 命令行

应用打包时会将 `infiarxiv` 一并内置到 `InfiArxiv.app/Contents/Resources/bin/infiarxiv`，可在应用「设置 → 文库 → 安装命令行工具」中创建 `~/.local/bin/infiarxiv` 软链接。Windows 会在 `%USERPROFILE%\.local\bin` 创建 `infiarxiv.cmd`，设置页提供用户 PATH 的 PowerShell 命令。删除该入口即可卸载 CLI。也可以从源码构建：

```sh
go build ./cmd/infiarxiv       # 在当前目录生成 infiarxiv
npm run build:cli              # 构建到 resources/<GOOS>-<GOARCH>/bin，macOS 默认构建两种架构
```

跨平台打包时，给构建命令设置 `INFIARXIV_TARGET_GOOS` 和 `INFIARXIV_TARGET_GOARCH`，与 mygo 的目标一致。例如 Windows x64 使用 `windows` 和 `amd64`。

### 数据目录与并发

- 数据目录规则与桌面应用一致：正式版 `~/Library/Application Support/InfiArxiv`，加 `--dev` 使用 `InfiArxiv Dev`，也可通过 `--data-dir <dir>` 或环境变量 `INFIARXIV_DATA_DIR` 指定。文库位置自动从 `settings.json` 读取。
- **应用运行时**：CLI 通过数据目录下的本地 Unix socket（`control.sock`，权限 `0600`，不监听 TCP）将操作交给应用执行，界面实时更新。
- **应用未运行时**：CLI 持有数据目录里的文件锁（`lock`）直接读写文库文件夹；应用启动时获取同一把锁，不会冲突。读操作（`list` / `show` / `search`）在两种模式下结果一致。

### 常用命令

所有命令均支持 `--json` 输出稳定的 JSON 结构（详见 `infiarxiv skill print`），错误信息以中文输出到 `stderr` 并返回非零退出码；`<id>` 参数支持库内 ID、带或不带版本的 arXiv 编号或 arXiv 链接。

```sh
infiarxiv list [--tag T]... [--starred] [--sort added|opened|title|published] [--limit N]
infiarxiv show <id|arxivId>
infiarxiv search <query>
infiarxiv arxiv search <query> [--max N]
infiarxiv add <arxivId|url>... [--tag T]...
infiarxiv import <pdf>... [--tag T]...
infiarxiv tags
infiarxiv tag add|rm <id> <tag>...
infiarxiv tag rename <old> <new>
infiarxiv star|unstar <id>
infiarxiv rm <id>... [--yes]
infiarxiv open <id> [--page N]
infiarxiv translate <id> [--appendix]
infiarxiv path <id> [--pdf|--dir]
infiarxiv bib <id>...
infiarxiv notes show|path|append|export <id> ...
```

### Agent Skill

`infiarxiv` 内嵌了 `skills/infiarxiv/SKILL.md`，可一键安装给 Claude Code 等支持 skill 的 Agent：

```sh
infiarxiv skill install                       # 默认安装到 ~/.claude/skills/infiarxiv/SKILL.md
infiarxiv skill install --dir /path/to/skills # 安装到指定目录
infiarxiv skill print                         # 打印 SKILL.md 内容
```

## 开发

需要 Go 1.27.3+ 和 Node.js 22.6+（没有 Bun 也可以，脚本使用 npm）。

```sh
npm install          # 依赖，并把 pdf.js 的字体/CMap 资源复制到 public/pdfjs
npx mygo dev         # 开发模式：Vite 热更新 + Go 改动自动重启
npx mygo build       # 打包到 build/<os>-<arch>/（macOS 生成 .app 和 .dmg）
go test ./...        # 后端测试
```

`npx mygo generate` 会根据 Go 服务重新生成 `src/mygo.ts` 和 `locales/catalog_gen.go`（`mygo dev` / `mygo build` 会自动执行）。

`node scripts/layout-dump.ts paper.pdf` 打印在一篇 PDF 中识别出的段落（类型、位置、文字），调整段落识别时用。

调试：设置 `INFIARXIV_DEBUG_ADDR=127.0.0.1:18790` 后启动，应用会在该回环地址上提供 `POST /eval`（在页面中执行 JS）、`GET /shot`（页面截图）和 `POST /focus`，方便自动化测试。不设置时不会启动。

## 结构

```
main.go, services.go      MyGo 应用入口与暴露给前端的服务（设置、文献库、arXiv、翻译、助手）
services_sync.go          WebDAV 同步的设置、定时与退出前同步
keystore.go               API Key 与 WebDAV 密码存储（正式版用系统钥匙串；开发版用仅当前用户可读的文件）
internal/llm              OpenAI / Anthropic 两种格式的流式客户端，关闭思考的请求参数规则
internal/engine           翻译引擎：段落批量请求、流式解析、重试
internal/translate        翻译任务队列
internal/fonts            为导出的 PDF 准备系统中文字体（从字体集合中取出单个字体）
internal/assistant        划线提问：上下文组织、对话存储
internal/arxiv            arXiv 检索与下载
internal/library          本地文献库（PDF、译文、提取的正文、对话）
internal/davsync          WebDAV 客户端与文库文件夹的增量同步（按论文合并索引、冲突副本、删除墓碑）
src/                      前端（TypeScript + Vite + pdf.js）；layout.ts 识别段落，overlay.ts 显示译文，pdfexport.ts 导出 PDF
locales/                  应用的语言目录（声明为简体中文，系统菜单和右键菜单随之显示中文）
```

## 翻译引擎

1. **识别段落**（`src/layout.ts`）：用 pdf.js 读出每页文字的位置和字体，合并成行，再按行距、缩进、字号和字体合并成段落；识别标题、图表标题、参考文献，按栏排出阅读顺序。作者信息、公式、图中标签、页码不翻译。
2. **批量请求**（`internal/engine`）：按阅读顺序把段落合并成请求，每个约 6000 字符（可调），默认一次发一个请求，可在设置中调为多个并发。每段标记为 `<seg id="N">…</seg>`，提示词带上论文标题和摘要，要求模型把跨栏、跨页断开的段落连贯地翻译，公式写成 LaTeX。15 页的论文大约 8 个请求。
3. **流式拆分**：边接收边按编号拆回各段，立即推送到阅读器显示。模型漏掉的段落会拆小重发（每段最多 3 次），仍失败的保留原文；密钥、模型错误（400/401/403/404）立即停止。中断或取消后已翻译的段落保留，「继续翻译」只补未完成的部分。
4. **显示**（`src/overlay.ts`）：译文按段落位置覆盖在页面上，随缩放一起缩放，自动缩小字号以放进原段落的范围；`$…$` 用 KaTeX 渲染。译文可以划选提问。

## 导出 PDF

阅读器工具栏的「导出 PDF」菜单在本地生成，不再调用模型（同一菜单也可在访达中显示保存在论文目录里的 PDF）：

- **译文 PDF**：以原 PDF 为底，用白色块盖住每个已翻译的段落，在原位置排入译文。排版按段落框宽度断行（处理中文标点禁则），自动缩小字号以放进原段落范围，正文两端对齐；`$…$` 公式转成 Unicode 文字，上下标用小字号升降。原文的图、表、公式、链接都保留，译文是真实文字，可以选中、复制、搜索。
- **对照版 PDF**：原文页与译文页交替。

字体和阅读器里的译文一致，在「设置 → 外观」中选择：宋体（Songti SC，默认）或黑体（华文黑体 Heiti SC），正文常规、标题粗体；所选字体不在系统中时改用另一种，再找不到时用 Arial Unicode。只嵌入用到的字形，15 页的论文约 2 MB。换字体后已生成的 PDF 不会自动重做，导出时才按新字体重新生成。生成的文件保存在论文目录，并可导出到任意位置。

## 划线提问的上下文

首轮发给模型的消息按以下结构组织（可在助手面板点「查看上下文」看到实际内容）：

- `<paper>`：标题、作者、arXiv 编号与分类、发表日期、摘要；
- `<paper_text>`：阅读器用 pdf.js 提取的正文，按页标注。不超过「上下文上限」（默认 6 万字符）时发送全文，否则发送第 1 页和划选处附近的页面，优先正文、后参考文献；
- `<selection>`：划选的原文、它在页面文本层中的前文（约 1500 字）和后文（约 800 字）、页码，以及推断出的所在章节标题；
- 在译文上划选时，会提示模型对照同页原文理解，并指出译文可能的问题；
- `<question>`：用户的问题。

追问时沿用首轮的完整上下文，后续轮次只追加问题和回答。系统提示词要求模型以论文为依据、区分论文内容与背景知识、结合本文语境解释符号、用 LaTeX 写公式。

## 许可证

本项目基于 [GNU General Public License v3.0](LICENSE) 开源。
