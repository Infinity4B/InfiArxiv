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
  macos: {
    minimumSystemVersion: "13.0",
    icon: "resources/icon.icns",
    infoPlist: {
      // PDFs are listed as fileAssociations below, but mygo ranks them
      // Default, which could make InfiArxiv the app PDFs open with. It is
      // only offered: in Finder’s 打开方式 menu, and to PDFs dropped on its
      // Dock icon. This entry replaces the one mygo writes.
      CFBundleDocumentTypes: [
        {
          CFBundleTypeName: "PDF 文稿",
          CFBundleTypeRole: "Viewer",
          LSHandlerRank: "Alternate",
          LSItemContentTypes: ["com.adobe.pdf"],
        },
      ],
    },
  },
  // …which the bundle holds as AppIcon.icns, so it need not ship twice.
  resourcesExclude: ["icon.icns"],
  // The app is written in Chinese: its bundle declares it, so the system's
  // menus and the web view's context menu are Chinese too.
  i18n: { dir: "locales", source: "zh-Hans" },
  // PDFs opened with the app reach mygo.App.OnOpenFile, which imports them.
  fileAssociations: [{ ext: ["pdf"], name: "PDF 文稿", mimeType: "application/pdf", role: "Viewer" }],
});
