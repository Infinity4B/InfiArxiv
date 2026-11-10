package main

import (
	"context"

	"github.com/egoist/mygo"

	"infiarxiv/internal/library"
)

// CategoriesChanged is sent with the library's categories, in order,
// whenever they or the papers in them change.
var CategoriesChanged = mygo.NewEvent[[]string]("categories:changed")

func categoriesChanged(c *core) {
	_ = CategoriesChanged.Broadcast(c.lib.Categories())
}

// Categories returns the library's categories, in order.
func (*LibraryService) Categories() ([]string, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return c.lib.Categories(), nil
}

// SetTags sets the categories a paper is in. Categories new to the
// library are created.
func (*LibraryService) SetTags(id string, tags []string) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	p, err := c.lib.SetTags(id, tags)
	if err == nil {
		categoriesChanged(c)
	}
	return p, err
}

// AddTag puts a paper in a category, creating it when new.
func (*LibraryService) AddTag(id, category string) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	p, err := c.lib.AddTag(id, category)
	if err == nil {
		categoriesChanged(c)
	}
	return p, err
}

// CreateCategory adds an empty category at the end of the list.
func (*LibraryService) CreateCategory(name string) ([]string, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	list, err := c.lib.CreateCategory(name)
	if err == nil {
		categoriesChanged(c)
	}
	return list, err
}

// RenameCategory renames a category, also in every paper in it.
func (*LibraryService) RenameCategory(from, to string) ([]string, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	list, err := c.lib.RenameCategory(from, to)
	if err == nil {
		categoriesChanged(c)
	}
	return list, err
}

// DeleteCategory removes a category after asking. Its papers stay in the
// library. It reports whether the category was deleted.
func (*LibraryService) DeleteCategory(ctx context.Context, name string) (bool, error) {
	c, err := app.get()
	if err != nil {
		return false, err
	}
	n := 0
	for _, p := range c.lib.List() {
		for _, t := range p.Tags {
			if t == name {
				n++
			}
		}
	}
	detail := "分类中没有论文。"
	if n > 0 {
		detail = "分类中的论文仍保留在文献库中，只是不再属于这个分类。"
	}
	res, err := mygo.Dialog.Message(mygo.MessageOptions{
		Parent:             mygo.CallerWindow(ctx),
		Type:               mygo.MessageWarning,
		Message:            "删除分类“" + name + "”？",
		Detail:             detail,
		Buttons:            []string{"取消", "删除"},
		DestructiveButtons: []int{1},
	})
	if err != nil || res.Button != 1 {
		return false, err
	}
	if _, err := c.lib.DeleteCategory(name); err != nil {
		return false, err
	}
	categoriesChanged(c)
	return true, nil
}

// ReorderCategories puts the categories in the order of names.
func (*LibraryService) ReorderCategories(names []string) ([]string, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	list, err := c.lib.ReorderCategories(names)
	if err == nil {
		categoriesChanged(c)
	}
	return list, err
}
