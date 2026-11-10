// Renders the app icon from its SVG sources into resources/icon.png (1024 px,
// the icon of every platform) and resources/icon.icns (macOS, drawn per size).
//
//   node scripts/make-icon.mjs [source]     (default source: assets/app-icon)
//
// <source>.svg is drawn at 128 px and up, <source>-64.svg at 64 px and
// <source>-small.svg at 16 and 32 px, each falling back to the larger one.
// So `node scripts/make-icon.mjs docs/icon-candidates/A-fold` switches to a
// candidate. Needs macOS (iconutil) and Google Chrome, or CHROME=<path>.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const source = process.argv[2] ?? "assets/app-icon";
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const pick = (...names) => resolve(names.map((n) => `${source}${n}.svg`).find((f) => existsSync(f)) ?? `${source}.svg`);
const svgFor = (px) => (px <= 32 ? pick("-small", "-64", "") : px <= 64 ? pick("-64", "-small", "") : pick(""));

const tmp = mkdtempSync(join(tmpdir(), "infiarxiv-icon-"));
const rendered = new Map();
function render(px) {
  if (rendered.has(px)) return rendered.get(px);
  const html = join(tmp, `${px}.html`), png = join(tmp, `${px}.png`);
  writeFileSync(html, `<html><body style="margin:0;background:transparent"><img src="${pathToFileURL(svgFor(px))}" width="${px}" height="${px}" style="display:block"></body></html>`);
  execFileSync(chrome, ["--headless", "--disable-gpu", "--hide-scrollbars", "--default-background-color=00000000",
    "--force-device-scale-factor=1", `--window-size=${px},${px}`, `--screenshot=${png}`, pathToFileURL(html).href], { stdio: "ignore" });
  rendered.set(px, png);
  return png;
}

try {
  const iconset = join(tmp, "icon.iconset");
  execFileSync("mkdir", [iconset]);
  for (const pt of [16, 32, 128, 256, 512]) {
    copyFileSync(render(pt), join(iconset, `icon_${pt}x${pt}.png`));
    copyFileSync(render(pt * 2), join(iconset, `icon_${pt}x${pt}@2x.png`));
  }
  copyFileSync(render(1024), "resources/icon.png");
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", "resources/icon.icns"]);
  console.log("wrote resources/icon.png and resources/icon.icns from", source);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
