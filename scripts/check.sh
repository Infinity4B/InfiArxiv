#!/bin/sh
# Every check a PR must pass: `npm run check`. CI and the pre-push hook run it too.
set -e
cd "$(dirname "$0")/.."

step() { printf '\n== %s\n' "$1"; }

step "mygo generate leaves no diff"
npx mygo generate >/dev/null
if ! git diff --quiet -- src/mygo.ts locales/catalog_gen.go; then
  git --no-pager diff --stat -- src/mygo.ts locales/catalog_gen.go
  echo "Run \`npm run generate\` and commit the result." >&2
  exit 1
fi

step "tsc"
npx tsc --noEmit

step "vitest"
npx vitest run --dir src --silent

step "vite build"
node scripts/copy-pdfjs-assets.mjs
npx vite build --logLevel error

step "gofmt"
unformatted=$(gofmt -l $(git ls-files -co --exclude-standard '*.go'))
if [ -n "$unformatted" ]; then
  echo "$unformatted"
  echo "Run gofmt -w on the files above." >&2
  exit 1
fi

step "go vet"
go vet ./...

step "go test"
go test ./...

printf '\nAll checks passed.\n'
