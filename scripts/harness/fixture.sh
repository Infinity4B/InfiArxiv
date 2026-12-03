#!/usr/bin/env bash
# Copies regression paper files and PDF export fonts into scratch/<id>/
# without ever modifying the originals in Application Support.
#
# Usage:
#   scripts/harness/fixture.sh [id...]
# Default IDs: 2606.18363 2306.14048 2605.29713
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DATA_DIR="${INFIARXIV_DATA_DIR:-$HOME/Library/Application Support/InfiArxiv}"
LIB_DIR="$DATA_DIR/library"
FONTS_DIR="$DATA_DIR/fonts"

if [ "$#" -gt 0 ]; then
  IDS=("$@")
else
  IDS=(2606.18363 2306.14048 2605.29713)
fi

FONT_FILES=(
  songtisc-regular.ttf
  songtisc-bold.ttf
  symbols0.ttf
  heitisc-regular.ttf
  heitisc-bold.ttf
)

for id in "${IDS[@]}"; do
  src="$LIB_DIR/$id"
  dst="$ROOT/scratch/$id"
  if [ ! -d "$src" ] || [ ! -f "$src/paper.pdf" ]; then
    echo "error: paper fixture not found: $src/paper.pdf" >&2
    exit 1
  fi
  mkdir -p "$dst/fonts"

  copied=()
  for name in paper.pdf layout.json; do
    if [ -f "$src/$name" ]; then
      cp -f "$src/$name" "$dst/$name"
      chmod u+w "$dst/$name"
      copied+=("$name")
    fi
  done

  shopt -s nullglob
  for tr in "$src"/translation.*.json; do
    base="$(basename "$tr")"
    cp -f "$tr" "$dst/$base"
    chmod u+w "$dst/$base"
    copied+=("$base")
  done
  shopt -u nullglob

  fonts_copied=()
  for f in "${FONT_FILES[@]}"; do
    if [ -f "$FONTS_DIR/$f" ]; then
      cp -f "$FONTS_DIR/$f" "$dst/fonts/$f"
      chmod u+w "$dst/fonts/$f"
      fonts_copied+=("$f")
    fi
  done

  echo "fixture $id -> scratch/$id"
  echo "  paper: ${copied[*]}"
  echo "  fonts: ${fonts_copied[*]:-(none found in $FONTS_DIR)}"
done
