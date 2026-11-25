package main

import (
	"context"

	"github.com/egoist/mygo"

	"infiarxiv/internal/library"
)

// AnnotationChanged tells the page that a paper's annotations.json changed
// outside the current editor (e.g. via WebDAV sync or another trigger).
// PaperID == "" means a sync may have changed multiple papers' annotations.
var AnnotationChanged = mygo.NewEvent[AnnotationChangedInfo]("annotation:changed")

// AnnotationChangedInfo identifies which paper's annotations changed.
type AnnotationChangedInfo struct {
	PaperID string `json:"paperId"`
	Source  string `json:"source,omitempty"`
}

// AnnotationsService exposes per-paper highlights and annotations to the frontend.
type AnnotationsService struct{}

// List returns all non-deleted annotations for paperID sorted by page and creation time.
func (AnnotationsService) List(paperID string) ([]library.Annotation, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return c.lib.Annotations(paperID)
}

// Save creates or updates an annotation in <paperID>/annotations.json.
func (AnnotationsService) Save(_ context.Context, paperID string, item library.Annotation) (library.Annotation, error) {
	c, err := app.get()
	if err != nil {
		return library.Annotation{}, err
	}
	before := c.lib.AnnotationCount(paperID)
	saved, err := c.lib.SaveAnnotation(paperID, item)
	if err != nil {
		return library.Annotation{}, err
	}
	after := c.lib.AnnotationCount(paperID)
	if before != after {
		if p, gerr := c.lib.Get(paperID); gerr == nil {
			_ = PaperChanged.Broadcast(p)
		}
	}
	_ = AnnotationChanged.Broadcast(AnnotationChangedInfo{PaperID: paperID, Source: "app"})
	return saved, nil
}

// Delete soft-deletes an annotation (sets deleted=true tombstone) in <paperID>/annotations.json.
func (AnnotationsService) Delete(paperID, annotationID string) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	before := c.lib.AnnotationCount(paperID)
	if _, err := c.lib.DeleteAnnotation(paperID, annotationID); err != nil {
		return err
	}
	after := c.lib.AnnotationCount(paperID)
	if before != after {
		if p, gerr := c.lib.Get(paperID); gerr == nil {
			_ = PaperChanged.Broadcast(p)
		}
	}
	_ = AnnotationChanged.Broadcast(AnnotationChangedInfo{PaperID: paperID, Source: "app"})
	return nil
}
