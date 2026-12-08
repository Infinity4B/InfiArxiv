import { defineConfig } from "mygo-cli";
import pkg from "./package.json" with { type: "json" };

const version = (process.env.INFIARXIV_VERSION || pkg.version).trim();

export default defineConfig({
  name: "InfiArxiv",
  slug: "infiarxiv",
  identifier: "com.infinity4b.infiarxiv",
  version,
  copyright: "© 2026 Infinity4B",
  // `mygo dev` runs devCommand and loads devUrl; `mygo build` runs
  // buildCommand and embeds frontendDist into the app. INFIARXIV_DEV_PORT
  // moves the dev server off 5173 (vite.config.ts reads it too), so several
  // dev apps can run side by side.
  devUrl: `http://localhost:${process.env.INFIARXIV_DEV_PORT || 5173}`,
  devCommand: "npm run dev:web",
  buildCommand: "npm run build:web && npm run build:cli",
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
      // Default, which could make InfiArxiv the app PDFs open with. This
      // entry replaces mygo’s: InfiArxiv is only offered, in Finder’s 打开方式
      // menu and for PDFs dropped on its Dock icon.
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
  // macOS holds AppIcon.icns and Windows embeds icon.png into its .syso
  // resource object, so neither needs to be copied alongside the executable.
  resourcesExclude: ["icon.icns", "icon.png"],
  // The app is written in Chinese: its bundle declares it, so the system's
  // menus and the web view's context menu are Chinese too.
  i18n: { dir: "locales", source: "zh-Hans" },
  // PDFs opened with the app reach mygo.App.OnOpenFile, which imports them.
  fileAssociations: [{ ext: ["pdf"], name: "PDF 文稿", mimeType: "application/pdf", role: "Viewer" }],
  // Custom URL scheme infiarxiv://paper/<id>?page=<N> opens the paper in the app.
  urlSchemes: ["infiarxiv"],
});
