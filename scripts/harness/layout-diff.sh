#!/usr/bin/env bash
# Runs scripts/layout-dump.ts --json on both origin/main (or --base <ref>) and
# the current working tree (or --head <ref>), then prints a block-level diff.
#
# Usage:
#   scripts/harness/layout-diff.sh [--base <ref>] [--head <ref>] [id_or_pdf...]
# Default papers: 2606.18363 2306.14048 2605.29713
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DATA_DIR="${INFIARXIV_DATA_DIR:-$HOME/Library/Application Support/InfiArxiv}"
BASE_REF="origin/main"
HEAD_REF=""
PAPERS=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --base)
      BASE_REF="${2:?missing value for --base}"
      shift 2
      ;;
    --head)
      HEAD_REF="${2:?missing value for --head}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: scripts/harness/layout-diff.sh [--base <ref>] [--head <ref>] [id_or_pdf...]"
      echo "Default papers: 2606.18363 2306.14048 2605.29713"
      exit 0
      ;;
    *)
      PAPERS+=("$1")
      shift
      ;;
  esac
done

if [ "${#PAPERS[@]}" -eq 0 ]; then
  PAPERS=(2606.18363 2306.14048 2605.29713)
fi

# Keep temp files inside scratch/ (no leading dot) so Node walks up to the
# repository's node_modules and package.json ("type": "module") automatically.
TMP_DIR="$ROOT/scratch/layout-diff-$$"
BASE_DIR="$TMP_DIR/base"
mkdir -p "$BASE_DIR"
trap 'rm -rf "$TMP_DIR"' EXIT

git -C "$ROOT" archive "$BASE_REF" -- src scripts/layout-dump.ts | tar -x -C "$BASE_DIR"

if [ -n "$HEAD_REF" ]; then
  HEAD_DIR="$TMP_DIR/head"
  mkdir -p "$HEAD_DIR"
  git -C "$ROOT" archive "$HEAD_REF" -- src scripts/layout-dump.ts | tar -x -C "$HEAD_DIR"
  HEAD_LABEL="$HEAD_REF"
else
  HEAD_DIR="$ROOT"
  HEAD_LABEL="HEAD(worktree)"
fi

resolve_pdf() {
  local arg="$1"
  if [ -f "$arg" ]; then
    echo "$arg"
  elif [ -d "$arg" ] && [ -f "$arg/paper.pdf" ]; then
    echo "$arg/paper.pdf"
  elif [ -f "$ROOT/scratch/$arg/paper.pdf" ]; then
    echo "$ROOT/scratch/$arg/paper.pdf"
  elif [ -f "$DATA_DIR/library/$arg/paper.pdf" ]; then
    echo "$DATA_DIR/library/$arg/paper.pdf"
  else
    echo "error: cannot locate PDF for '$arg'" >&2
    return 1
  fi
}

echo "Comparing layout: $BASE_REF vs $HEAD_LABEL"
for p in "${PAPERS[@]}"; do
  pdf="$(resolve_pdf "$p")"
  base_json="$TMP_DIR/base.json"
  head_json="$TMP_DIR/head.json"
  node "$BASE_DIR/scripts/layout-dump.ts" "$pdf" --json "$base_json" >/dev/null 2>"$TMP_DIR/base.err"
  node "$HEAD_DIR/scripts/layout-dump.ts" "$pdf" --json "$head_json" >/dev/null 2>"$TMP_DIR/head.err"
  node "$ROOT/scripts/harness/layout-diff.ts" "$p" "$base_json" "$head_json" "$BASE_REF" "$HEAD_LABEL"
done
