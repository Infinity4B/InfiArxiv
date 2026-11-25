package main

import (
	"fmt"
	"strconv"
	"strings"
)

type flagKind int

const (
	flagBool flagKind = iota
	flagString
	flagStringSlice
	flagInt
)

type flagDef struct {
	name  string
	short string
	kind  flagKind
}

type parsedFlags struct {
	bools   map[string]bool
	strings map[string]string
	slices  map[string][]string
	ints    map[string]int
	set     map[string]bool
	args    []string
}

func (p *parsedFlags) Bool(name string) bool      { return p.bools[name] }
func (p *parsedFlags) String(name string) string  { return p.strings[name] }
func (p *parsedFlags) Slice(name string) []string { return p.slices[name] }
func (p *parsedFlags) Int(name string) int        { return p.ints[name] }
func (p *parsedFlags) Has(name string) bool       { return p.set[name] }

// parseArgs parses flags and positional arguments in any order (like GNU getopt),
// stopping flag recognition after "--". Global flags (--json, --dev, --data-dir,
// -h/--help) are always accepted alongside command-specific defs.
func parseArgs(raw []string, defs ...flagDef) (*parsedFlags, error) {
	all := append([]flagDef{
		{name: "json", kind: flagBool},
		{name: "dev", kind: flagBool},
		{name: "data-dir", kind: flagString},
		{name: "help", short: "h", kind: flagBool},
	}, defs...)
	byName := map[string]flagDef{}
	byShort := map[string]flagDef{}
	for _, d := range all {
		byName[d.name] = d
		if d.short != "" {
			byShort[d.short] = d
		}
	}
	out := &parsedFlags{
		bools:   map[string]bool{},
		strings: map[string]string{},
		slices:  map[string][]string{},
		ints:    map[string]int{},
		set:     map[string]bool{},
	}
	for i := 0; i < len(raw); i++ {
		tok := raw[i]
		if tok == "--" {
			out.args = append(out.args, raw[i+1:]...)
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			out.args = append(out.args, tok)
			continue
		}
		var (
			def    flagDef
			ok     bool
			val    string
			hasVal bool
			disp   string
		)
		if strings.HasPrefix(tok, "--") {
			body := tok[2:]
			name := body
			if eq := strings.IndexByte(body, '='); eq >= 0 {
				name, val, hasVal = body[:eq], body[eq+1:], true
			}
			disp = "--" + name
			def, ok = byName[name]
		} else {
			body := tok[1:]
			name := body
			if eq := strings.IndexByte(body, '='); eq >= 0 {
				name, val, hasVal = body[:eq], body[eq+1:], true
			}
			disp = "-" + name
			def, ok = byShort[name]
		}
		if !ok {
			return nil, fmt.Errorf("未知选项：%s", disp)
		}
		switch def.kind {
		case flagBool:
			if hasVal {
				b, err := strconv.ParseBool(val)
				if err != nil {
					return nil, fmt.Errorf("选项 %s 需要布尔值", disp)
				}
				out.bools[def.name] = b
			} else {
				out.bools[def.name] = true
			}
			out.set[def.name] = true
		case flagString, flagStringSlice, flagInt:
			if !hasVal {
				if i+1 >= len(raw) {
					return nil, fmt.Errorf("选项 %s 缺少参数值", disp)
				}
				i++
				val = raw[i]
			}
			switch def.kind {
			case flagString:
				out.strings[def.name] = val
			case flagStringSlice:
				out.slices[def.name] = append(out.slices[def.name], val)
			case flagInt:
				n, err := strconv.Atoi(val)
				if err != nil {
					return nil, fmt.Errorf("选项 %s 需要整数值：%s", disp, val)
				}
				out.ints[def.name] = n
			}
			out.set[def.name] = true
		}
	}
	return out, nil
}
