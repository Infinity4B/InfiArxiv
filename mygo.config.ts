import { defineConfig } from "mygo-cli";

export default defineConfig({
  name: "InfiArxiv",
  slug: "infiarxiv",
  identifier: "com.infinity4b.infiarxiv",
  version: "0.1.0",
  copyright: "© 2026 Infinity4B",
  // `mygo dev` runs devCommand and loads devUrl; `mygo build` runs
  // buildCommand and embeds frontendDist into the app.
  devUrl: "http://localhost:5173",
  devCommand: "npm run dev:web",
  buildCommand: "npm run build:web",
  frontendDist: "dist",
  bindings: "src/mygo.ts",
  out: "build",
  // resources/icon.png is the icon everywhere; on macOS the .icns made from
  // assets/app-icon*.svg by scripts/make-icon.mjs takes its place, so the
  // small sizes get their simplified drawing.
  macos: { minimumSystemVersion: "13.0", icon: "resources/icon.icns" },
  // …which the bundle holds as AppIcon.icns, so it need not ship twice.
  resourcesExclude: ["icon.icns"],
  // The app is written in Chinese: its bundle declares it, so the system's
  // menus and the web view's context menu are Chinese too.
  i18n: { dir: "locales", source: "zh-Hans" },
});
