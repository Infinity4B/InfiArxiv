package main

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"testing"
)

func TestCropPNG(t *testing.T) {
	// 200x100 Retina image corresponding to 100x50 CSS viewport (2x scale).
	src := image.NewRGBA(image.Rect(0, 0, 200, 100))
	red := color.RGBA{255, 0, 0, 255}
	for y := 20; y < 60; y++ {
		for x := 40; x < 120; x++ {
			src.Set(x, y, red)
		}
	}
	var raw bytes.Buffer
	if err := png.Encode(&raw, src); err != nil {
		t.Fatalf("encode: %v", err)
	}
	cropped, err := cropPNG(raw.Bytes(), 20, 10, 40, 20, 100, 50)
	if err != nil {
		t.Fatalf("cropPNG: %v", err)
	}
	out, err := png.Decode(bytes.NewReader(cropped))
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if out.Bounds().Dx() != 80 || out.Bounds().Dy() != 40 {
		t.Fatalf("cropped size = %dx%d, want 80x40", out.Bounds().Dx(), out.Bounds().Dy())
	}
	if got := color.RGBAModel.Convert(out.At(10, 10)); got != red {
		t.Fatalf("pixel (10,10) = %v, want %v", got, red)
	}
}
