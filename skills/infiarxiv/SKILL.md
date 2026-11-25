---
name: infiarxiv
description: 使用 infiarxiv 命令行工具检索、添加、导入、打标签、查看元数据、读写和导出论文 Markdown 笔记、读取和导出论文划线批注、导出 BibTeX、提交翻译并在 InfiArxiv 桌面应用中打开 arXiv 论文。当用户要求管理本地论文文献库、搜索或下载 arXiv 论文、按标签筛选未读论文、读取论文笔记或划线批注并整理总结追加到笔记、定位论文 PDF 路径或在阅读器中跳转到指定页时使用。
---

# InfiArxiv 命令行文献库管理

`infiarxiv` 与 InfiArxiv 桌面应用共享同一个文献库：
- **App 运行时**：通过本地 Unix socket（`<dataDir>/control.sock`）交由 App 执行修改，界面实时刷新。
- **App 未运行时**：持有 `<dataDir>/lock` 文件锁直接读写文献库；`list` / `show` / `search` 在两种模式下结果一致。

## 何时使用

- 在 arXiv 上搜索论文并下载到本地文献库
- 导入本地 PDF 并打标签
- 按标签、星标、排序或关键词检索已有文献库
- 查看论文完整元数据、摘要、译文状态、阅读进度与本地文件路径
- 给论文打标签、移除标签、重命名标签、星标/取消星标
- 在 InfiArxiv 阅读器中打开指定论文并跳转到第 N 页
- 导出 BibTeX 引用
- 读取论文的 Markdown 笔记、把阅读总结追加到笔记，或导出笔记与插图
- 读取并导出论文上的划线摘录与批注，整理成结构化读书笔记
- 将论文提交给正在运行的 InfiArxiv 翻译队列

## 通用参数与 ID 规则

- 所有命令都支持 `--json`，**作为 Agent 调用时务必优先加上 `--json`**，输出结构稳定、易于解析。
- `--dev`：操作开发版数据目录（`InfiArxiv Dev`）。
- `--data-dir <dir>` 或环境变量 `INFIARXIV_DATA_DIR`：指定数据目录。
- `<id>` 参数支持：库内 ID（如 `2306.14048`、`local-a1b2c3d4e5`）、arXiv 编号（带不带版本均可，如 `2306.14048v2`、`arXiv:2306.14048`、`hep-th/9901001`）或 arXiv 链接（`https://arxiv.org/abs/...`、`https://arxiv.org/pdf/...`）。
- 出错时中文错误信息写到 `stderr`，退出码非零。

## 常用命令

```sh
# 列出文献库
infiarxiv list [--tag T]... [--starred] [--sort added|opened|title|published] [--limit N] --json

# 查看单篇论文详情（元数据、标签、译文、进度、文件路径）
infiarxiv show <id|arxivId> --json

# 在本地文献库按标题、作者、摘要、arXiv 编号检索
infiarxiv search "<query>" --json

# 在 arXiv 上检索（支持 ti:、au:、cat: 等语法）
infiarxiv arxiv search "<query>" [--max N] --json

# 从 arXiv 下载并加入文献库（已存在则跳过）
infiarxiv add <arxivId|url>... [--tag T]... --json

# 导入本地 PDF
infiarxiv import <pdf>... [--tag T]... --json

# 标签管理
infiarxiv tags --json
infiarxiv tag add <id> <tag>... --json
infiarxiv tag rm <id> <tag>... --json
infiarxiv tag rename <old> <new> --json

# 星标与删除
infiarxiv star <id> --json
infiarxiv unstar <id> --json
infiarxiv rm <id>... --yes --json

# 在 App 中打开（App 未运行时自动启动并等待就绪）
infiarxiv open <id> [--page N] --json

# 提交翻译任务（需要 App 正在运行且论文已生成段落数据）
infiarxiv translate <id> [--appendix] --json

# 获取文件路径与 BibTeX
infiarxiv path <id> [--pdf|--dir] --json
infiarxiv bib <id>... --json

# 读写与导出论文 Markdown 笔记（App 运行时走控制接口并实时刷新面板）
infiarxiv notes show <id> --json
infiarxiv notes path <id> --json
infiarxiv notes append <id> --file summary.md --json
printf "## 阅读总结\n\n要点...\n" | infiarxiv notes append <id> --json
infiarxiv notes export <id> --out /path/to/dir --json

# 读取与导出论文的划线和批注
infiarxiv annotations list <id> --json
infiarxiv annotations export <id> --format md
infiarxiv annotations export <id> --format json
```

## `--json` 输出字段速查

- **`list` / `search`**：`PaperSummary[]`
  - `id`、`arxivId`、`version`、`title`、`authors`（数组）、`categories`（数组）、`published`、`starred`、`tags`（数组）、`addedAt`、`openedAt`（未打开时省略）、`lastPage`、`pages`、`translations`（译文语言数组，如 `["zh-Hans"]`）、`hasNotes`（有笔记时为 `true`）、`annotationCount`（有批注时为整数）
- **`show`**：`PaperDetail`
  - 包含上述字段及 `abstract`、`absUrl`、`modifiedAt`、`readingProgress`（0~1 浮点，未知时省略）、`file`、`dir`、`pdfPath`、`hasNotes`、`annotationCount`、`translations`（对象数组，含 `language`、`partial`、`review`、`model`、`createdAt`、`file`、`filePath`、`bilingual`、`bilingualPath`）
- **`arxiv search`**：`{ total, start, papers: [{ id, version, title, authors, abstract, categories, published, updated, comment, pdfUrl, absUrl }] }`
- **`add`**：`{ added: PaperSummary[], skipped: PaperSummary[], failed: [{ ref, error }] }`
- **`import`**：`{ imported: PaperSummary[], failed: [{ path, error }] }`
- **`tags`**：`[{ name, count }]`
- **`tag add` / `tag rm` / `star` / `unstar`**：`PaperSummary`
- **`tag rename`**：`{ old, new, tags: [{ name, count }] }`
- **`rm`**：`{ removed: [{ id, title }] }`
- **`open`**：`{ id, title, page, launched }`
- **`translate`**：`Task`（`id`、`paperId`、`title`、`source`、`target`、`status`、`message`、`percent`、`model`、`appendix` 等）
- **`path`**：`{ id, dir, pdf }`
- **`bib`**：`[{ id, key, bibtex }]`
- **`notes show`**：`{ id, title, path, exists, text, hash, images }`
- **`notes path`**：`{ id, dir, path, exists }`
- **`notes append`**：`{ id, title, path, hash, appendedBytes }`
- **`notes export`**：`{ id, title, outDir, markdownPath, images }`
- **`annotations list`** / **`annotations export --format json`**：`{ id, title, path, count, annotations: [{ id, kind, color, side, page, rects, segment, range, language, text, comment, createdAt, modifiedAt, deleted }] }`

## 典型流程

### 1. 找某主题的论文，加入库并打标签

```sh
# 1) 在 arXiv 检索候选论文
infiarxiv arxiv search "cat:cs.CL speculative decoding" --max 10 --json

# 2) 与用户确认或筛选目标论文后下载并打标签
infiarxiv add 2211.17192 2302.01318 --tag "推理加速" --tag "待读" --json
```

### 2. 列出某标签下还没读的论文

```sh
# 获取该标签下全部论文
infiarxiv list --tag "待读" --sort added --json
```

判断「未读」的标准：
- `openedAt` 缺失（从未打开过），或
- `lastPage` 缺失 / 远小于 `pages`（例如尚未读完）。

### 3. 打开某篇论文并跳到第 N 页

```sh
# 若只记得关键词，先在本地库检索出 ID
infiarxiv search "attention is all you need" --json

# 打开并跳到第 5 页
infiarxiv open 1706.03762 --page 5 --json
```

### 4. 获取本地 PDF 路径或导出引用

```sh
infiarxiv path 2306.14048 --pdf --json
infiarxiv bib 2306.14048 1706.03762
```

### 5. 读取已有笔记并把总结追加到笔记

```sh
# 1) 查看论文当前笔记（了解已有内容，避免重复）
infiarxiv notes show 2306.14048 --json

# 2) 将整理好的 Markdown 总结追加到 notes.md 末尾（App 打开着该笔记会自动刷新）
cat <<'EOF' | infiarxiv notes append 2306.14048 --json
## 核心贡献

- 提出 ...
- 参考 [第 3 页](infiarxiv://paper/2306.14048?page=3)
EOF

# 3) 需要给用户打包分享时，连同插图一起导出到目录
infiarxiv notes export 2306.14048 --out ./exported-notes --json
```

### 6. 读取划线与批注，整理成读书笔记

```sh
# 1) 列出用户在该论文原文和译文上的全部划线与批注
infiarxiv annotations list 2306.14048 --json

# 2) 或直接导出为带回跳链接的 Markdown 摘录
infiarxiv annotations export 2306.14048 --format md

# 3) 结合已有笔记整理结构化总结并追加回笔记
infiarxiv notes show 2306.14048 --json
```

## 注意事项

1. **删除前必须向用户确认**：`infiarxiv rm` 会从磁盘永久删除原文 PDF、译文与译文 PDF（若配置了 WebDAV 同步还会记录删除墓碑，同步到其他设备）。在非交互环境中必须显式传 `--yes` 才会执行；**切勿在未征得用户明确同意的情况下运行 `infiarxiv rm ... --yes`**。
2. **`translate` 依赖运行中的 App**：如果 App 未启动会报错退出；此外论文需要先在阅读器中打开过以提取段落数据（`layout.json`）。
3. **多标签筛选语义**：`infiarxiv list --tag A --tag B` 返回**同时**带有 `A` 和 `B` 两个标签的论文。
4. **重复添加安全**：`infiarxiv add` 遇到库中已有的论文会自动跳过并归入 `skipped`，不会覆盖现有译文或标签。
