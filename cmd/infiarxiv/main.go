// Command infiarxiv manages the InfiArxiv paper library from the terminal.
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"infiarxiv/internal/arxiv"
	"infiarxiv/internal/control"
	"infiarxiv/internal/library"
	"infiarxiv/skills"
)

// version is injected at build time via -ldflags "-X main.version=<ver>".
var version = "dev"

type cliEnv struct {
	stdin       io.Reader
	stdout      io.Writer
	stderr      io.Writer
	isTTY       func() bool
	launchApp   func(ctx context.Context, dataDir string, dev bool) error
	openTimeout time.Duration
}

func defaultEnv() *cliEnv {
	return &cliEnv{
		stdin:       os.Stdin,
		stdout:      os.Stdout,
		stderr:      os.Stderr,
		isTTY:       stdinIsTTY,
		launchApp:   defaultLaunchApp,
		openTimeout: 15 * time.Second,
	}
}

func stdinIsTTY() bool {
	fi, err := os.Stdin.Stat()
	if err != nil {
		return false
	}
	return fi.Mode()&os.ModeCharDevice != 0
}

func main() {
	env := defaultEnv()
	if err := run(context.Background(), os.Args[1:], env); err != nil {
		fmt.Fprintf(env.stderr, "错误：%v\n", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, rawArgs []string, env *cliEnv) error {
	if env == nil {
		env = defaultEnv()
	}
	if env.openTimeout <= 0 {
		env.openTimeout = 15 * time.Second
	}
	// Peel off leading global flags before the subcommand so both
	// `infiarxiv --json list` and `infiarxiv list --json` work seamlessly.
	var (
		preJSON    bool
		preDev     bool
		preDataDir string
		rest       []string
	)
	for i := 0; i < len(rawArgs); i++ {
		tok := rawArgs[i]
		switch {
		case tok == "--json":
			preJSON = true
		case tok == "--dev":
			preDev = true
		case tok == "--data-dir":
			if i+1 >= len(rawArgs) {
				return errors.New("选项 --data-dir 缺少参数值")
			}
			i++
			preDataDir = rawArgs[i]
		case strings.HasPrefix(tok, "--data-dir="):
			preDataDir = strings.TrimPrefix(tok, "--data-dir=")
		case tok == "-h" || tok == "--help":
			printUsage(env.stdout)
			return nil
		case tok == "-v" || tok == "--version":
			return cmdVersion(rawArgs[i+1:], preJSON, env)
		default:
			rest = rawArgs[i:]
			i = len(rawArgs)
		}
	}
	if len(rest) == 0 {
		printUsage(env.stdout)
		return nil
	}
	cmd := rest[0]
	subArgs := rest[1:]
	if cmd == "help" {
		printUsage(env.stdout)
		return nil
	}
	if cmd == "version" {
		return cmdVersion(subArgs, preJSON, env)
	}

	resolveCtx := func(pf *parsedFlags) (dataDir string, asJSON bool, dev bool, err error) {
		asJSON = preJSON || pf.Bool("json")
		dev = preDev || pf.Bool("dev")
		dirFlag := pf.String("data-dir")
		if dirFlag == "" {
			dirFlag = preDataDir
		}
		dataDir, err = control.ResolveDataDir(dirFlag, dev)
		return dataDir, asJSON, dev, err
	}

	switch cmd {
	case "list":
		return cmdList(ctx, subArgs, env, resolveCtx)
	case "show":
		return cmdShow(ctx, subArgs, env, resolveCtx)
	case "search":
		return cmdSearch(ctx, subArgs, env, resolveCtx)
	case "arxiv":
		return cmdArxiv(ctx, subArgs, env, resolveCtx)
	case "add":
		return cmdAdd(ctx, subArgs, env, resolveCtx)
	case "import":
		return cmdImport(ctx, subArgs, env, resolveCtx)
	case "tag":
		return cmdTag(ctx, subArgs, env, resolveCtx)
	case "tags":
		return cmdTags(ctx, subArgs, env, resolveCtx)
	case "star":
		return cmdStar(ctx, subArgs, true, env, resolveCtx)
	case "unstar":
		return cmdStar(ctx, subArgs, false, env, resolveCtx)
	case "rm":
		return cmdRm(ctx, subArgs, env, resolveCtx)
	case "open":
		return cmdOpen(ctx, subArgs, env, resolveCtx)
	case "translate":
		return cmdTranslate(ctx, subArgs, env, resolveCtx)
	case "path":
		return cmdPath(ctx, subArgs, env, resolveCtx)
	case "bib":
		return cmdBib(ctx, subArgs, env, resolveCtx)
	case "notes":
		return cmdNotes(ctx, subArgs, env, resolveCtx)
	case "annotations":
		return cmdAnnotations(ctx, subArgs, env, resolveCtx)
	case "skill":
		return cmdSkill(ctx, subArgs, env, resolveCtx)
	default:
		return fmt.Errorf("未知命令：%s（运行 infiarxiv --help 查看用法）", cmd)
	}
}

type ctxResolver func(pf *parsedFlags) (dataDir string, asJSON bool, dev bool, err error)

func cmdList(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args,
		flagDef{name: "tag", kind: flagStringSlice},
		flagDef{name: "starred", kind: flagBool},
		flagDef{name: "sort", kind: flagString},
		flagDef{name: "limit", kind: flagInt},
	)
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv list [--tag T]... [--starred] [--sort added|opened|title|published] [--limit N] [--json]")
		return nil
	}
	if len(pf.args) > 0 {
		return fmt.Errorf("list 不接受多余参数：%s", strings.Join(pf.args, " "))
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	opts := control.ListOptions{
		Tags:    pf.Slice("tag"),
		Starred: pf.Bool("starred"),
		Sort:    pf.String("sort"),
		Limit:   pf.Int("limit"),
	}
	return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		var resp control.PapersResponse
		if client != nil {
			resp, err = client.Papers(ctx)
		} else {
			resp, err = local.Papers(ctx)
		}
		if err != nil {
			return err
		}
		filtered, err := control.FilterAndSort(resp.Papers, opts)
		if err != nil {
			return err
		}
		out := toSummaries(filtered)
		if asJSON {
			return writeJSON(env.stdout, out)
		}
		printPaperList(env.stdout, out)
		return nil
	})
}

func cmdShow(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args)
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv show <id|arxivId> [--json]")
		return nil
	}
	if len(pf.args) != 1 {
		return errors.New("用法：infiarxiv show <id|arxivId>")
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	ref := pf.args[0]
	return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		var resp control.PapersResponse
		if client != nil {
			resp, err = client.Papers(ctx)
		} else {
			resp, err = local.Papers(ctx)
		}
		if err != nil {
			return err
		}
		p, err := control.ResolvePaper(resp.Papers, ref)
		if err != nil {
			return err
		}
		d := toDetail(p, resp.LibraryDir)
		if asJSON {
			return writeJSON(env.stdout, d)
		}
		printPaperDetail(env.stdout, d)
		return nil
	})
}

func cmdSearch(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args)
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv search <query> [--json]")
		return nil
	}
	if len(pf.args) == 0 {
		return errors.New("请提供检索关键词：infiarxiv search <query>")
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	q := strings.Join(pf.args, " ")
	return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		var resp control.PapersResponse
		if client != nil {
			resp, err = client.Papers(ctx)
		} else {
			resp, err = local.Papers(ctx)
		}
		if err != nil {
			return err
		}
		matched := control.SearchPapers(resp.Papers, q)
		out := toSummaries(matched)
		if asJSON {
			return writeJSON(env.stdout, out)
		}
		printPaperList(env.stdout, out)
		return nil
	})
}

func cmdArxiv(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintln(env.stdout, "用法：infiarxiv arxiv search <query> [--max N] [--json]")
		return nil
	}
	if args[0] != "search" {
		return fmt.Errorf("未知子命令：arxiv %s（可用：arxiv search）", args[0])
	}
	pf, err := parseArgs(args[1:], flagDef{name: "max", kind: flagInt})
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv arxiv search <query> [--max N] [--json]")
		return nil
	}
	if len(pf.args) == 0 {
		return errors.New("请提供 arXiv 检索词：infiarxiv arxiv search <query>")
	}
	_, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	maxN := 10
	if pf.Has("max") {
		maxN = pf.Int("max")
		if maxN <= 0 || maxN > 100 {
			return errors.New("--max 必须在 1 到 100 之间")
		}
	}
	q := strings.Join(pf.args, " ")
	result, err := arxiv.Search(ctx, q, 0, maxN, arxiv.SortRelevance)
	if err != nil {
		return err
	}
	if asJSON {
		return writeJSON(env.stdout, result)
	}
	printArxivResults(env.stdout, result)
	return nil
}

func cmdAdd(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args, flagDef{name: "tag", kind: flagStringSlice})
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv add <arxivId|url>... [--tag T]... [--json]")
		return nil
	}
	if len(pf.args) == 0 {
		return errors.New("请提供至少一个 arXiv 编号或链接：infiarxiv add <arxivId|url>...")
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	req := control.AddRequest{Refs: pf.args, Tags: pf.Slice("tag")}
	return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		var resp control.AddResponse
		if client != nil {
			resp, err = client.Add(ctx, req)
		} else {
			resp, err = local.Add(ctx, req)
		}
		if err != nil {
			return err
		}
		out := AddOutput{
			Added:   toSummaries(resp.Added),
			Skipped: toSummaries(resp.Skipped),
			Failed:  resp.Failed,
		}
		if out.Failed == nil {
			out.Failed = []control.RefError{}
		}
		if asJSON {
			if err := writeJSON(env.stdout, out); err != nil {
				return err
			}
		} else {
			for _, p := range out.Added {
				fmt.Fprintf(env.stdout, "已添加 %s：%s\n", p.ID, p.Title)
			}
			for _, p := range out.Skipped {
				fmt.Fprintf(env.stdout, "已跳过（已在库中）%s：%s\n", p.ID, p.Title)
			}
			for _, f := range out.Failed {
				fmt.Fprintf(env.stderr, "添加失败 %s：%s\n", f.Ref, f.Error)
			}
		}
		if len(out.Failed) > 0 {
			return fmt.Errorf("%d 篇论文添加失败", len(out.Failed))
		}
		return nil
	})
}

func cmdImport(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args, flagDef{name: "tag", kind: flagStringSlice})
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv import <pdf>... [--tag T]... [--json]")
		return nil
	}
	if len(pf.args) == 0 {
		return errors.New("请提供至少一个 PDF 文件路径：infiarxiv import <pdf>...")
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	absPaths := make([]string, len(pf.args))
	for i, p := range pf.args {
		abs, err := filepath.Abs(p)
		if err != nil {
			abs = p
		}
		absPaths[i] = abs
	}
	req := control.ImportRequest{Paths: absPaths, Tags: pf.Slice("tag")}
	return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		var resp control.ImportResponse
		if client != nil {
			resp, err = client.Import(ctx, req)
		} else {
			resp, err = local.Import(ctx, req)
		}
		if err != nil {
			return err
		}
		out := ImportOutput{
			Imported: toSummaries(resp.Imported),
			Failed:   resp.Failed,
		}
		if out.Failed == nil {
			out.Failed = []control.PathError{}
		}
		if asJSON {
			if err := writeJSON(env.stdout, out); err != nil {
				return err
			}
		} else {
			for _, p := range out.Imported {
				fmt.Fprintf(env.stdout, "已导入 %s：%s\n", p.ID, p.Title)
			}
			for _, f := range out.Failed {
				fmt.Fprintf(env.stderr, "导入失败 %s：%s\n", f.Path, f.Error)
			}
		}
		if len(out.Failed) > 0 {
			return fmt.Errorf("%d 个文件导入失败", len(out.Failed))
		}
		return nil
	})
}

func cmdTags(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args)
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv tags [--json]")
		return nil
	}
	if len(pf.args) > 0 {
		return fmt.Errorf("tags 不接受多余参数：%s", strings.Join(pf.args, " "))
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		var resp control.TagsResponse
		if client != nil {
			resp, err = client.Tags(ctx)
		} else {
			resp, err = local.Tags(ctx)
		}
		if err != nil {
			return err
		}
		tags := resp.Tags
		if tags == nil {
			tags = []control.TagCount{}
		}
		if asJSON {
			return writeJSON(env.stdout, tags)
		}
		if len(tags) == 0 {
			fmt.Fprintln(env.stdout, "文献库中还没有标签。")
			return nil
		}
		for _, t := range tags {
			fmt.Fprintf(env.stdout, "%-20s %d\n", t.Name, t.Count)
		}
		return nil
	})
}

func cmdTag(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintln(env.stdout, "用法：\n  infiarxiv tag add <id> <tag>... [--json]\n  infiarxiv tag rm <id> <tag>... [--json]\n  infiarxiv tag rename <old> <new> [--json]")
		return nil
	}
	sub := args[0]
	pf, err := parseArgs(args[1:])
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：\n  infiarxiv tag add <id> <tag>... [--json]\n  infiarxiv tag rm <id> <tag>... [--json]\n  infiarxiv tag rename <old> <new> [--json]")
		return nil
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	switch sub {
	case "add", "rm":
		if len(pf.args) < 2 {
			return fmt.Errorf("用法：infiarxiv tag %s <id> <tag>...", sub)
		}
		req := control.TagEditRequest{Ref: pf.args[0], Tags: pf.args[1:]}
		return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
			var p library.Paper
			if sub == "add" {
				if client != nil {
					p, err = client.TagAdd(ctx, req)
				} else {
					p, err = local.TagAdd(ctx, req)
				}
			} else {
				if client != nil {
					p, err = client.TagRemove(ctx, req)
				} else {
					p, err = local.TagRemove(ctx, req)
				}
			}
			if err != nil {
				return err
			}
			s := toSummary(p)
			if asJSON {
				return writeJSON(env.stdout, s)
			}
			fmt.Fprintf(env.stdout, "%s 标签：%s\n", s.ID, strings.Join(s.Tags, ", "))
			return nil
		})
	case "rename":
		if len(pf.args) != 2 {
			return errors.New("用法：infiarxiv tag rename <old> <new>")
		}
		req := control.TagRenameRequest{Old: pf.args[0], New: pf.args[1]}
		return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
			var resp control.TagRenameResponse
			if client != nil {
				resp, err = client.TagRename(ctx, req)
			} else {
				resp, err = local.TagRename(ctx, req)
			}
			if err != nil {
				return err
			}
			if resp.Tags == nil {
				resp.Tags = []control.TagCount{}
			}
			if asJSON {
				return writeJSON(env.stdout, resp)
			}
			fmt.Fprintf(env.stdout, "已将标签 %q 重命名为 %q\n", resp.Old, resp.New)
			return nil
		})
	default:
		return fmt.Errorf("未知子命令：tag %s（可用：add、rm、rename）", sub)
	}
}

func cmdStar(ctx context.Context, args []string, starred bool, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args)
	if err != nil {
		return err
	}
	name := "star"
	if !starred {
		name = "unstar"
	}
	if pf.Bool("help") {
		fmt.Fprintf(env.stdout, "用法：infiarxiv %s <id> [--json]\n", name)
		return nil
	}
	if len(pf.args) != 1 {
		return fmt.Errorf("用法：infiarxiv %s <id>", name)
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	req := control.StarRequest{Ref: pf.args[0], Starred: starred}
	return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		var p library.Paper
		if client != nil {
			p, err = client.Star(ctx, req)
		} else {
			p, err = local.Star(ctx, req)
		}
		if err != nil {
			return err
		}
		s := toSummary(p)
		if asJSON {
			return writeJSON(env.stdout, s)
		}
		if starred {
			fmt.Fprintf(env.stdout, "已加星标：%s（%s）\n", s.ID, s.Title)
		} else {
			fmt.Fprintf(env.stdout, "已取消星标：%s（%s）\n", s.ID, s.Title)
		}
		return nil
	})
}

func cmdRm(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args, flagDef{name: "yes", short: "y", kind: flagBool})
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv rm <id>... [--yes] [--json]")
		return nil
	}
	if len(pf.args) == 0 {
		return errors.New("请提供至少一个要删除的论文 ID：infiarxiv rm <id>...")
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	yes := pf.Bool("yes")
	if !yes && !env.isTTY() {
		return errors.New("非交互终端删除论文需要加上 --yes 参数")
	}

	// Resolve targets under the lock, then release it while waiting for input.
	var targets []library.Paper
	err = withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		var listResp control.PapersResponse
		if client != nil {
			listResp, err = client.Papers(ctx)
		} else {
			listResp, err = local.Papers(ctx)
		}
		if err != nil {
			return err
		}
		seen := map[string]bool{}
		for _, ref := range pf.args {
			p, err := control.ResolvePaper(listResp.Papers, ref)
			if err != nil {
				return err
			}
			if seen[p.ID] {
				continue
			}
			seen[p.ID] = true
			targets = append(targets, p)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if !yes {
		fmt.Fprintf(env.stderr, "即将从文献库永久删除以下 %d 篇论文：\n", len(targets))
		for _, p := range targets {
			fmt.Fprintf(env.stderr, "  - %s  %s\n", p.ID, p.Title)
		}
		fmt.Fprint(env.stderr, "确认删除？[y/N] ")
		line, _ := bufio.NewReader(env.stdin).ReadString('\n')
		ans := strings.ToLower(strings.TrimSpace(line))
		if ans != "y" && ans != "yes" {
			if asJSON {
				return writeJSON(env.stdout, RemoveOutput{Removed: []control.RemovedPaper{}, Cancelled: true})
			}
			fmt.Fprintln(env.stdout, "已取消。")
			return nil
		}
	}
	return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		ids := make([]string, len(targets))
		for i, p := range targets {
			ids[i] = p.ID
		}
		var rmResp control.RemoveResponse
		if client != nil {
			rmResp, err = client.Remove(ctx, control.RemoveRequest{Refs: ids})
		} else {
			rmResp, err = local.Remove(ctx, control.RemoveRequest{Refs: ids})
		}
		if err != nil {
			return err
		}
		out := RemoveOutput{Removed: rmResp.Removed}
		if out.Removed == nil {
			out.Removed = []control.RemovedPaper{}
		}
		if asJSON {
			return writeJSON(env.stdout, out)
		}
		for _, r := range out.Removed {
			fmt.Fprintf(env.stdout, "已删除 %s：%s\n", r.ID, r.Title)
		}
		return nil
	})
}

func cmdOpen(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args, flagDef{name: "page", kind: flagInt})
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv open <id> [--page N] [--json]")
		return nil
	}
	if len(pf.args) != 1 {
		return errors.New("用法：infiarxiv open <id> [--page N]")
	}
	page := 0
	if pf.Has("page") {
		page = pf.Int("page")
		if page < 1 {
			return errors.New("--page 必须是大于 0 的整数")
		}
	}
	dataDir, asJSON, dev, err := res(pf)
	if err != nil {
		return err
	}
	ref := pf.args[0]
	sock := control.SocketPath(dataDir)
	client := control.NewClient(sock)
	launched := false

	if _, err := client.Ping(ctx); err != nil {
		// Verify the paper exists before launching the App.
		var resolvedID string
		if err := withBackend(ctx, dataDir, func(c *control.Client, local *control.LocalHandler) error {
			var resp control.PapersResponse
			var rerr error
			if c != nil {
				resp, rerr = c.Papers(ctx)
			} else {
				resp, rerr = local.Papers(ctx)
			}
			if rerr != nil {
				return rerr
			}
			p, rerr := control.ResolvePaper(resp.Papers, ref)
			if rerr != nil {
				return rerr
			}
			resolvedID = p.ID
			return nil
		}); err != nil {
			return err
		}
		ref = resolvedID

		// Check once more in case App came up while we resolved.
		if _, perr := client.Ping(ctx); perr != nil {
			if err := env.launchApp(ctx, dataDir, dev); err != nil {
				return err
			}
			launched = true
			deadline := time.Now().Add(env.openTimeout)
			ready := false
			for time.Now().Before(deadline) {
				if _, perr := client.Ping(ctx); perr == nil {
					ready = true
					break
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(100 * time.Millisecond):
				}
			}
			if !ready {
				return errors.New("等待 InfiArxiv 启动就绪超时")
			}
		}
	}

	resp, err := client.Open(ctx, control.OpenRequest{Ref: ref, Page: page})
	if err != nil {
		return err
	}
	out := OpenOutput{ID: resp.ID, Title: resp.Title, Page: resp.Page, Launched: launched}
	if asJSON {
		return writeJSON(env.stdout, out)
	}
	if out.Page > 0 {
		fmt.Fprintf(env.stdout, "已在 InfiArxiv 中打开 %s（第 %d 页）：%s\n", out.ID, out.Page, out.Title)
	} else {
		fmt.Fprintf(env.stdout, "已在 InfiArxiv 中打开 %s：%s\n", out.ID, out.Title)
	}
	return nil
}

func cmdTranslate(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args, flagDef{name: "appendix", kind: flagBool})
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv translate <id> [--appendix] [--json]")
		return nil
	}
	if len(pf.args) != 1 {
		return errors.New("用法：infiarxiv translate <id> [--appendix]")
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	client := control.NewClient(control.SocketPath(dataDir))
	if _, err := client.Ping(ctx); err != nil {
		return errors.New("InfiArxiv 未运行，无法提交翻译任务。请先打开 InfiArxiv 后再试。")
	}
	resp, err := client.Translate(ctx, control.TranslateRequest{
		Ref:      pf.args[0],
		Appendix: pf.Bool("appendix"),
	})
	if err != nil {
		return err
	}
	if asJSON {
		return writeJSON(env.stdout, resp.Task)
	}
	printTask(env.stdout, resp.Task)
	return nil
}

func cmdPath(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args,
		flagDef{name: "pdf", kind: flagBool},
		flagDef{name: "dir", kind: flagBool},
	)
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv path <id> [--pdf|--dir] [--json]")
		return nil
	}
	if pf.Bool("pdf") && pf.Bool("dir") {
		return errors.New("--pdf 和 --dir 不能同时指定")
	}
	if len(pf.args) != 1 {
		return errors.New("用法：infiarxiv path <id> [--pdf|--dir]")
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	ref := pf.args[0]
	return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		var resp control.PapersResponse
		if client != nil {
			resp, err = client.Papers(ctx)
		} else {
			resp, err = local.Papers(ctx)
		}
		if err != nil {
			return err
		}
		p, err := control.ResolvePaper(resp.Papers, ref)
		if err != nil {
			return err
		}
		d := toDetail(p, resp.LibraryDir)
		out := PathOutput{ID: d.ID, Dir: d.Dir, PDF: d.PDFPath}
		if asJSON {
			return writeJSON(env.stdout, out)
		}
		if pf.Bool("dir") {
			fmt.Fprintln(env.stdout, out.Dir)
		} else {
			fmt.Fprintln(env.stdout, out.PDF)
		}
		return nil
	})
}

func cmdBib(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	pf, err := parseArgs(args)
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv bib <id>... [--json]")
		return nil
	}
	if len(pf.args) == 0 {
		return errors.New("请提供至少一个论文 ID：infiarxiv bib <id>...")
	}
	dataDir, asJSON, _, err := res(pf)
	if err != nil {
		return err
	}
	return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
		var resp control.PapersResponse
		if client != nil {
			resp, err = client.Papers(ctx)
		} else {
			resp, err = local.Papers(ctx)
		}
		if err != nil {
			return err
		}
		used := map[string]int{}
		entries := make([]BibEntry, 0, len(pf.args))
		for _, ref := range pf.args {
			p, err := control.ResolvePaper(resp.Papers, ref)
			if err != nil {
				return err
			}
			key, bib := control.BibTeX(p, used)
			entries = append(entries, BibEntry{ID: p.ID, Key: key, BibTeX: bib})
		}
		if asJSON {
			return writeJSON(env.stdout, entries)
		}
		for i, e := range entries {
			if i > 0 {
				fmt.Fprintln(env.stdout)
			}
			fmt.Fprintln(env.stdout, e.BibTeX)
		}
		return nil
	})
}

func cmdNotes(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	usage := `用法：
  infiarxiv notes show <id> [--json]
  infiarxiv notes path <id> [--json]
  infiarxiv notes append <id> [--file F] [--json]
  infiarxiv notes export <id> --out DIR [--json]`
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintln(env.stdout, usage)
		return nil
	}
	sub := args[0]
	subArgs := args[1:]
	switch sub {
	case "show":
		pf, err := parseArgs(subArgs)
		if err != nil {
			return err
		}
		if pf.Bool("help") {
			fmt.Fprintln(env.stdout, "用法：infiarxiv notes show <id> [--json]")
			return nil
		}
		if len(pf.args) != 1 {
			return errors.New("用法：infiarxiv notes show <id>")
		}
		dataDir, asJSON, _, err := res(pf)
		if err != nil {
			return err
		}
		req := control.NoteShowRequest{Ref: pf.args[0]}
		return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
			var resp control.NoteShowResponse
			if client != nil {
				resp, err = client.NoteShow(ctx, req)
			} else {
				resp, err = local.NoteShow(ctx, req)
			}
			if err != nil {
				return err
			}
			if asJSON {
				return writeJSON(env.stdout, resp)
			}
			if !resp.Exists {
				fmt.Fprintln(env.stdout, "该论文还没有笔记。")
				return nil
			}
			_, err = io.WriteString(env.stdout, resp.Text)
			if err == nil && len(resp.Text) > 0 && !strings.HasSuffix(resp.Text, "\n") {
				_, err = fmt.Fprintln(env.stdout)
			}
			return err
		})
	case "path":
		pf, err := parseArgs(subArgs)
		if err != nil {
			return err
		}
		if pf.Bool("help") {
			fmt.Fprintln(env.stdout, "用法：infiarxiv notes path <id> [--json]")
			return nil
		}
		if len(pf.args) != 1 {
			return errors.New("用法：infiarxiv notes path <id>")
		}
		dataDir, asJSON, _, err := res(pf)
		if err != nil {
			return err
		}
		req := control.NoteShowRequest{Ref: pf.args[0]}
		return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
			var resp control.NoteShowResponse
			if client != nil {
				resp, err = client.NoteShow(ctx, req)
			} else {
				resp, err = local.NoteShow(ctx, req)
			}
			if err != nil {
				return err
			}
			out := NotePathOutput{
				ID:     resp.ID,
				Dir:    filepath.Dir(resp.Path),
				Path:   resp.Path,
				Exists: resp.Exists,
			}
			if asJSON {
				return writeJSON(env.stdout, out)
			}
			fmt.Fprintln(env.stdout, out.Path)
			return nil
		})
	case "append":
		pf, err := parseArgs(subArgs, flagDef{name: "file", kind: flagString})
		if err != nil {
			return err
		}
		if pf.Bool("help") {
			fmt.Fprintln(env.stdout, "用法：infiarxiv notes append <id> [--file F] [--json]（未指定 --file 时从 stdin 读取）")
			return nil
		}
		if len(pf.args) != 1 {
			return errors.New("用法：infiarxiv notes append <id> [--file F]")
		}
		dataDir, asJSON, _, err := res(pf)
		if err != nil {
			return err
		}
		var raw []byte
		if filePath := pf.String("file"); filePath != "" {
			raw, err = os.ReadFile(filePath)
			if err != nil {
				return fmt.Errorf("读取文件失败：%w", err)
			}
		} else {
			raw, err = io.ReadAll(env.stdin)
			if err != nil {
				return fmt.Errorf("读取标准输入失败：%w", err)
			}
		}
		text := string(raw)
		if strings.TrimSpace(text) == "" {
			return errors.New("追加的笔记内容不能为空")
		}
		req := control.NoteAppendRequest{Ref: pf.args[0], Text: text}
		return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
			var resp control.NoteAppendResponse
			if client != nil {
				resp, err = client.NoteAppend(ctx, req)
			} else {
				resp, err = local.NoteAppend(ctx, req)
			}
			if err != nil {
				return err
			}
			if asJSON {
				return writeJSON(env.stdout, resp)
			}
			fmt.Fprintf(env.stdout, "已追加到 %s 的笔记：%s\n", resp.ID, resp.Path)
			return nil
		})
	case "export":
		pf, err := parseArgs(subArgs, flagDef{name: "out", kind: flagString})
		if err != nil {
			return err
		}
		if pf.Bool("help") {
			fmt.Fprintln(env.stdout, "用法：infiarxiv notes export <id> --out DIR [--json]")
			return nil
		}
		if len(pf.args) != 1 {
			return errors.New("用法：infiarxiv notes export <id> --out DIR")
		}
		outDir := pf.String("out")
		if strings.TrimSpace(outDir) == "" {
			return errors.New("请指定导出目录：--out DIR")
		}
		absOut, err := filepath.Abs(outDir)
		if err != nil {
			return err
		}
		dataDir, asJSON, _, err := res(pf)
		if err != nil {
			return err
		}
		req := control.NoteExportRequest{Ref: pf.args[0], OutDir: absOut}
		return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
			var resp control.NoteExportResponse
			if client != nil {
				resp, err = client.NoteExport(ctx, req)
			} else {
				resp, err = local.NoteExport(ctx, req)
			}
			if err != nil {
				return err
			}
			if asJSON {
				return writeJSON(env.stdout, resp)
			}
			if len(resp.Images) > 0 {
				fmt.Fprintf(env.stdout, "已导出笔记到 %s（含 %d 张图片）\n", resp.MarkdownPath, len(resp.Images))
			} else {
				fmt.Fprintf(env.stdout, "已导出笔记到 %s\n", resp.MarkdownPath)
			}
			return nil
		})
	default:
		return fmt.Errorf("未知子命令：notes %s（可用：show、path、append、export）", sub)
	}
}

type AnnotationsExportMarkdownOutput struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Format  string `json:"format"`
	Count   int    `json:"count"`
	Content string `json:"content"`
}

func cmdAnnotations(ctx context.Context, args []string, env *cliEnv, res ctxResolver) error {
	usage := `用法：
  infiarxiv annotations list <id> [--json]
  infiarxiv annotations export <id> [--format md|json] [--json]`
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintln(env.stdout, usage)
		return nil
	}
	sub := args[0]
	subArgs := args[1:]
	switch sub {
	case "list":
		pf, err := parseArgs(subArgs)
		if err != nil {
			return err
		}
		if pf.Bool("help") {
			fmt.Fprintln(env.stdout, "用法：infiarxiv annotations list <id> [--json]")
			return nil
		}
		if len(pf.args) != 1 {
			return errors.New("用法：infiarxiv annotations list <id>")
		}
		dataDir, asJSON, _, err := res(pf)
		if err != nil {
			return err
		}
		req := control.AnnotationsListRequest{Ref: pf.args[0]}
		return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
			var resp control.AnnotationsListResponse
			if client != nil {
				resp, err = client.AnnotationsList(ctx, req)
			} else {
				resp, err = local.AnnotationsList(ctx, req)
			}
			if err != nil {
				return err
			}
			if asJSON {
				return writeJSON(env.stdout, resp)
			}
			printAnnotationsList(env.stdout, resp)
			return nil
		})
	case "export":
		pf, err := parseArgs(subArgs, flagDef{name: "format", kind: flagString})
		if err != nil {
			return err
		}
		if pf.Bool("help") {
			fmt.Fprintln(env.stdout, "用法：infiarxiv annotations export <id> [--format md|json] [--json]")
			return nil
		}
		if len(pf.args) != 1 {
			return errors.New("用法：infiarxiv annotations export <id> [--format md|json]")
		}
		dataDir, asJSON, _, err := res(pf)
		if err != nil {
			return err
		}
		format := strings.ToLower(strings.TrimSpace(pf.String("format")))
		if format == "" {
			if asJSON {
				format = "json"
			} else {
				format = "md"
			}
		}
		if format != "md" && format != "json" {
			return fmt.Errorf("不支持的导出格式：%s（可用：md、json）", format)
		}
		req := control.AnnotationsListRequest{Ref: pf.args[0]}
		return withBackend(ctx, dataDir, func(client *control.Client, local *control.LocalHandler) error {
			var resp control.AnnotationsListResponse
			if client != nil {
				resp, err = client.AnnotationsList(ctx, req)
			} else {
				resp, err = local.AnnotationsList(ctx, req)
			}
			if err != nil {
				return err
			}
			if format == "json" {
				return writeJSON(env.stdout, resp)
			}
			md := formatAnnotationsMarkdown(resp)
			if asJSON {
				return writeJSON(env.stdout, AnnotationsExportMarkdownOutput{
					ID:      resp.ID,
					Title:   resp.Title,
					Format:  "md",
					Count:   resp.Count,
					Content: md,
				})
			}
			_, err = io.WriteString(env.stdout, md)
			return err
		})
	default:
		return fmt.Errorf("未知子命令：annotations %s（可用：list、export）", sub)
	}
}

func cmdSkill(_ context.Context, args []string, env *cliEnv, res ctxResolver) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintln(env.stdout, "用法：\n  infiarxiv skill install [--dir ~/.claude/skills] [--json]\n  infiarxiv skill print [--json]")
		return nil
	}
	sub := args[0]
	switch sub {
	case "print":
		pf, err := parseArgs(args[1:])
		if err != nil {
			return err
		}
		if pf.Bool("help") {
			fmt.Fprintln(env.stdout, "用法：infiarxiv skill print [--json]")
			return nil
		}
		_, asJSON, _, err := res(pf)
		if err != nil {
			return err
		}
		if asJSON {
			return writeJSON(env.stdout, SkillPrintOutput{Name: "infiarxiv", Content: string(skills.SkillMD)})
		}
		_, err = env.stdout.Write(skills.SkillMD)
		return err
	case "install":
		pf, err := parseArgs(args[1:], flagDef{name: "dir", kind: flagString})
		if err != nil {
			return err
		}
		if pf.Bool("help") {
			fmt.Fprintln(env.stdout, "用法：infiarxiv skill install [--dir ~/.claude/skills] [--json]")
			return nil
		}
		_, asJSON, _, err := res(pf)
		if err != nil {
			return err
		}
		dir := pf.String("dir")
		if dir == "" {
			home, err := os.UserHomeDir()
			if err != nil {
				return fmt.Errorf("无法获取用户主目录：%w", err)
			}
			dir = filepath.Join(home, ".claude", "skills")
		} else if dir == "~" || strings.HasPrefix(dir, "~/") {
			home, err := os.UserHomeDir()
			if err != nil {
				return fmt.Errorf("无法获取用户主目录：%w", err)
			}
			if dir == "~" {
				dir = home
			} else {
				dir = filepath.Join(home, dir[2:])
			}
		}
		absDir, err := filepath.Abs(dir)
		if err != nil {
			return err
		}
		target := filepath.Join(absDir, "infiarxiv", "SKILL.md")
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return fmt.Errorf("创建 skill 目录失败：%w", err)
		}
		if err := os.WriteFile(target, skills.SkillMD, 0o644); err != nil {
			return fmt.Errorf("写入 SKILL.md 失败：%w", err)
		}
		if asJSON {
			return writeJSON(env.stdout, SkillInstallOutput{Path: target, Installed: true})
		}
		fmt.Fprintf(env.stdout, "已安装 agent skill 到 %s\n", target)
		return nil
	default:
		return fmt.Errorf("未知子命令：skill %s（可用：install、print）", sub)
	}
}

func cmdVersion(args []string, preJSON bool, env *cliEnv) error {
	pf, err := parseArgs(args)
	if err != nil {
		return err
	}
	if pf.Bool("help") {
		fmt.Fprintln(env.stdout, "用法：infiarxiv version [--json]")
		return nil
	}
	if len(pf.args) > 0 {
		return fmt.Errorf("version 不接受多余参数：%s", strings.Join(pf.args, " "))
	}
	if preJSON || pf.Bool("json") {
		return writeJSON(env.stdout, VersionOutput{Version: version})
	}
	fmt.Fprintln(env.stdout, version)
	return nil
}

func printUsage(w io.Writer) {
	fmt.Fprint(w, `infiarxiv — InfiArxiv 文献库命令行工具

用法：
  infiarxiv [全局选项] <命令> [参数...]

全局选项：
  --json               以 JSON 格式输出（所有命令均支持）
  --dev                使用开发版数据目录（InfiArxiv Dev）
  --data-dir <dir>     指定数据目录（也可用环境变量 INFIARXIV_DATA_DIR）
  -v, --version        显示版本号
  -h, --help           显示帮助

命令：
  version              显示版本号
  list                 列出文献库 [--tag T]... [--starred] [--sort added|opened|title|published] [--limit N]
  show <id>            查看论文完整元数据、标签、译文、进度与文件路径
  search <query>       在文献库按标题、作者、摘要、arXiv 编号检索
  arxiv search <q>     检索 arXiv [--max N]
  add <ref>...         从 arXiv 下载并加入文献库 [--tag T]...
  import <pdf>...      导入本地 PDF [--tag T]...
  tags                 列出所有标签与论文数量
  tag add <id> <t>...  为论文添加标签
  tag rm <id> <t>...   移除论文标签
  tag rename <a> <b>   重命名标签
  star <id>            加星标
  unstar <id>          取消星标
  rm <id>...           删除论文 [--yes]
  open <id>            在 InfiArxiv 中打开论文 [--page N]
  translate <id>       提交到 InfiArxiv 翻译队列 [--appendix]
  path <id>            输出论文 PDF 或目录路径 [--pdf|--dir]
  bib <id>...          输出 BibTeX 引用
  notes show <id>      输出论文的 Markdown 笔记
  notes path <id>      输出论文 notes.md 路径
  notes append <id>    向论文笔记末尾追加内容 [--file F | stdin]
  notes export <id>    导出笔记和引用的图片 [--out DIR]
  annotations list <id>            列出论文的划线与批注
  annotations export <id>          导出批注 [--format md|json]
  skill install        安装 agent skill [--dir ~/.claude/skills]
  skill print          打印 agent skill 内容
`)
}
