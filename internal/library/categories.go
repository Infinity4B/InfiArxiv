package library

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"infiarxiv/internal/fsutil"
)

// A paper's categories are the names in Paper.Tags, kept in library.json
// with the rest of the paper, so they stay with the index wherever it goes.
//
// The order of the categories, and the ones that hold no paper yet, are
// kept beside the index in CategoriesFile: a list of names. That file is
// optional. A category a paper has but the file lacks is still shown,
// after the listed ones, so a library copied without the file, or opened
// by an older build that added tags, loses no category, only its order.
// library.json keeps its format, so older builds still read it.

// CategoriesFile is the name of the category list beside the index.
const CategoriesFile = "categories.json"

// TagColorsFile is the name of the optional tag color map beside the index.
// Older versions of the app ignore it while keeping categories.json intact.
const TagColorsFile = "tagcolors.json"

// maxCategoryLen is the longest category name, in characters.
const maxCategoryLen = 40

// maxColorLen bounds a tag color token (e.g. "blue" or "#3b82f6").
const maxColorLen = 24

// CategoryName returns name cleaned for use as a category: trimmed, with
// runs of white space as one space. It fails when the name is empty or
// too long.
func CategoryName(name string) (string, error) {
	name = strings.Join(strings.Fields(name), " ")
	if name == "" {
		return "", errors.New("标签名称不能为空")
	}
	if utf8.RuneCountInString(name) > maxCategoryLen {
		return "", errors.New("标签名称太长")
	}
	return name, nil
}

func (l *Library) categoriesPath() string {
	return filepath.Join(filepath.Dir(l.indexPath()), CategoriesFile)
}

func (l *Library) tagColorsPath() string {
	return filepath.Join(filepath.Dir(l.indexPath()), TagColorsFile)
}

// cleanColor normalizes a tag color token; "" clears the color.
func cleanColor(color string) (string, error) {
	color = strings.TrimSpace(color)
	if color == "" {
		return "", nil
	}
	if len(color) > maxColorLen {
		return "", errors.New("标签颜色无效")
	}
	for _, r := range color {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '#' || r == '-') {
			return "", errors.New("标签颜色无效")
		}
	}
	return strings.ToLower(color), nil
}

// readTagColorsLocked returns the tag color map, or an empty map when the
// file is missing or unreadable.
func (l *Library) readTagColorsLocked() map[string]string {
	out := map[string]string{}
	data, err := os.ReadFile(l.tagColorsPath())
	if err != nil {
		return out
	}
	var raw map[string]string
	if json.Unmarshal(data, &raw) != nil {
		return out
	}
	for k, v := range raw {
		name, err1 := CategoryName(k)
		col, err2 := cleanColor(v)
		if err1 == nil && err2 == nil && col != "" {
			out[name] = col
		}
	}
	return out
}

func (l *Library) writeTagColorsLocked(colors map[string]string) error {
	if colors == nil {
		colors = map[string]string{}
	}
	data, err := json.MarshalIndent(colors, "", "  ")
	if err != nil {
		return err
	}
	path := l.tagColorsPath()
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return fsutil.ReplaceFile(tmp, path)
}

// TagColors returns the color assigned to each tag.
func (l *Library) TagColors() map[string]string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.readTagColorsLocked()
}

// SetTagColor assigns color to tag name, or clears it when color is "".
func (l *Library) SetTagColor(name, color string) (map[string]string, error) {
	name, err := CategoryName(name)
	if err != nil {
		return nil, err
	}
	color, err = cleanColor(color)
	if err != nil {
		return nil, err
	}
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	colors := l.readTagColorsLocked()
	if color == "" {
		delete(colors, name)
	} else {
		colors[name] = color
	}
	if err := l.writeTagColorsLocked(colors); err != nil {
		return nil, err
	}
	return colors, nil
}

// readCategoriesLocked returns the names in the category file, cleaned,
// without duplicates; none when it is missing or unreadable.
func (l *Library) readCategoriesLocked() []string {
	data, err := os.ReadFile(l.categoriesPath())
	if err != nil {
		return nil
	}
	var names []string
	if json.Unmarshal(data, &names) != nil {
		return nil
	}
	out := make([]string, 0, len(names))
	for _, n := range names {
		if n, err := CategoryName(n); err == nil && !slices.Contains(out, n) {
			out = append(out, n)
		}
	}
	return out
}

func (l *Library) writeCategoriesLocked(names []string) error {
	if names == nil {
		names = []string{}
	}
	data, err := json.MarshalIndent(names, "", "  ")
	if err != nil {
		return err
	}
	path := l.categoriesPath()
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return fsutil.ReplaceFile(tmp, path)
}

// categoriesLocked returns every category in order: the listed ones, then
// those only papers name, sorted.
func (l *Library) categoriesLocked() []string {
	out := l.readCategoriesLocked()
	var extra []string
	for _, p := range l.papers {
		for _, t := range p.Tags {
			if !slices.Contains(out, t) && !slices.Contains(extra, t) {
				extra = append(extra, t)
			}
		}
	}
	slices.Sort(extra)
	return append(out, extra...)
}

// Categories returns the library's categories in order.
func (l *Library) Categories() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.categoriesLocked()
}

// cleanTags returns tags cleaned, without duplicates, in their order.
func cleanTags(tags []string) ([]string, error) {
	out := []string{}
	for _, t := range tags {
		t, err := CategoryName(t)
		if err != nil {
			return nil, err
		}
		if !slices.Contains(out, t) {
			out = append(out, t)
		}
	}
	return out, nil
}

// saveWithCategoriesLocked saves the index, then the category list with
// any category the papers name added at its end, so every category keeps
// its place from now on.
func (l *Library) saveWithCategoriesLocked(listed []string) error {
	if err := l.saveLocked(); err != nil {
		return err
	}
	return l.writeCategoriesLocked(l.mergeCategoriesLocked(listed))
}

// mergeCategoriesLocked returns listed followed by the categories only
// papers name.
func (l *Library) mergeCategoriesLocked(listed []string) []string {
	out := slices.Clone(listed)
	for _, c := range l.categoriesLocked() {
		if !slices.Contains(out, c) {
			out = append(out, c)
		}
	}
	return out
}

// SetTags sets the categories of a paper. Categories new to the library
// are added at the end of the list.
func (l *Library) SetTags(id string, tags []string) (Paper, error) {
	tags, err := cleanTags(tags)
	if err != nil {
		return Paper{}, err
	}
	// The library cannot move while its files are written.
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	p, ok := l.papers[id]
	if !ok {
		return Paper{}, errors.New("文献库中没有这篇论文")
	}
	listed := l.categoriesLocked()
	p.Tags = tags
	if len(p.Tags) == 0 {
		p.Tags = nil
	}
	p.ModifiedAt = time.Now()
	return l.clonePaper(p), l.saveWithCategoriesLocked(listed)
}

// AddTag puts a paper in a category, creating it when new.
func (l *Library) AddTag(id, name string) (Paper, error) {
	name, err := CategoryName(name)
	if err != nil {
		return Paper{}, err
	}
	// The library cannot move while its files are written.
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	p, ok := l.papers[id]
	if !ok {
		return Paper{}, errors.New("文献库中没有这篇论文")
	}
	listed := l.categoriesLocked()
	if !slices.Contains(p.Tags, name) {
		p.Tags = append(slices.Clone(p.Tags), name)
		p.ModifiedAt = time.Now()
	}
	return l.clonePaper(p), l.saveWithCategoriesLocked(listed)
}

// CreateCategory adds an empty category at the end of the list. A
// category of that name already there is kept where it is.
func (l *Library) CreateCategory(name string) ([]string, error) {
	name, err := CategoryName(name)
	if err != nil {
		return nil, err
	}
	// The library cannot move while its files are written.
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	list := l.categoriesLocked()
	if !slices.Contains(list, name) {
		list = append(list, name)
	}
	return list, l.writeCategoriesLocked(list)
}

// RenameCategory renames a category in the list and in every paper. When
// a category named to exists already, the two become one, in its place.
func (l *Library) RenameCategory(from, to string) ([]string, error) {
	to, err := CategoryName(to)
	if err != nil {
		return nil, err
	}
	// The library cannot move while its files are written.
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	list := l.categoriesLocked()
	i := slices.Index(list, from)
	if i < 0 {
		return nil, errors.New("没有这个标签")
	}
	if from == to {
		return list, nil
	}
	if slices.Contains(list, to) {
		list = slices.Delete(list, i, i+1)
	} else {
		list[i] = to
	}
	changed := false
	for _, p := range l.papers {
		j := slices.Index(p.Tags, from)
		if j < 0 {
			continue
		}
		tags := slices.Clone(p.Tags)
		if slices.Contains(tags, to) {
			tags = slices.Delete(tags, j, j+1)
		} else {
			tags[j] = to
		}
		p.Tags, p.ModifiedAt, changed = tags, time.Now(), true
	}
	if changed {
		if err := l.saveLocked(); err != nil {
			return nil, err
		}
	}
	if err := l.writeCategoriesLocked(list); err != nil {
		return nil, err
	}
	colors := l.readTagColorsLocked()
	if col, ok := colors[from]; ok {
		delete(colors, from)
		if _, exists := colors[to]; !exists {
			colors[to] = col
		}
		if err := l.writeTagColorsLocked(colors); err != nil {
			return nil, err
		}
	}
	return list, nil
}

// DeleteCategory removes a category from the list and from every paper.
// The papers stay in the library.
func (l *Library) DeleteCategory(name string) ([]string, error) {
	// The library cannot move while its files are written.
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	list := slices.DeleteFunc(l.categoriesLocked(), func(c string) bool { return c == name })
	changed := false
	for _, p := range l.papers {
		if !slices.Contains(p.Tags, name) {
			continue
		}
		p.Tags = slices.DeleteFunc(slices.Clone(p.Tags), func(t string) bool { return t == name })
		if len(p.Tags) == 0 {
			p.Tags = nil
		}
		p.ModifiedAt = time.Now()
		changed = true
	}
	if changed {
		if err := l.saveLocked(); err != nil {
			return nil, err
		}
	}
	if err := l.writeCategoriesLocked(list); err != nil {
		return nil, err
	}
	colors := l.readTagColorsLocked()
	if _, ok := colors[name]; ok {
		delete(colors, name)
		if err := l.writeTagColorsLocked(colors); err != nil {
			return nil, err
		}
	}
	return list, nil
}

// ReorderCategories puts the categories in the order of names. Names that
// are not categories are ignored, and categories names leaves out keep
// their order after the others.
func (l *Library) ReorderCategories(names []string) ([]string, error) {
	// The library cannot move while its files are written.
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	all := l.categoriesLocked()
	list := make([]string, 0, len(all))
	for _, n := range names {
		if slices.Contains(all, n) && !slices.Contains(list, n) {
			list = append(list, n)
		}
	}
	for _, c := range all {
		if !slices.Contains(list, c) {
			list = append(list, c)
		}
	}
	return list, l.writeCategoriesLocked(list)
}
