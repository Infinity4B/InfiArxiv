// Launches Vite with the mygo.ts stub plugin in the background, compiles (if
// needed) and runs the offscreen Swift WKWebView runner against a paper
// directory, writes PNG screenshot + DOM JSON inspection, and cleans up Vite
// on exit or error.
//
// Usage:
//   npm run harness:reader -- <paperDir|id> [options]
// Options:
//   --page <N>              1-based page number to render (default: 1)
//   --out <dir>             Output directory (default: scratch/reader-out)
//   --mode <mode>           translated | original | hover (default: translated)
//   --font <family>         songti | heiti (default: songti)
//   --theme <theme>         light | dark | system (default: light)
//   --lang <tag>            Translation language tag (auto-detected if omitted)
//   --scale <num>           Fixed PDF zoom scale (default: fit width)
//   --width <px>            WebView viewport width (default: 1000)
//   --height <px>           WebView viewport height (default: 1300)
//   --port <port>           Vite server port (default: ephemeral free port, never 5173)
//   --timeout <sec>         Wait timeout in seconds (default: 30)
//   --eval <js>             Extra JS expression evaluated after DONE
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../..");

function usage(): never {
  console.error(
    "Usage: npm run harness:reader -- <paperDir|id> [--page 1] [--out scratch/reader-out] [--mode translated|original|hover] [--font songti|heiti] [--theme light|dark|system] [--lang <tag>] [--scale <num>] [--width 1000] [--height 1300] [--port <port>] [--timeout 30] [--eval <js>]",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const positional: string[] = [];
let page = 1;
let outDir = join(repoRoot, "scratch/reader-out");
let mode = "translated";
let font = "songti";
let theme = "light";
let lang = "";
let scale = "";
let width = 1000;
let height = 1300;
let port = 0;
let timeoutSec = 30;
let evalExpr = "";

for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "-h" || a === "--help") usage();
  else if (a === "--page") page = Number(args[++i] ?? usage());
  else if (a === "--out") outDir = resolve(args[++i] ?? usage());
  else if (a === "--mode") mode = args[++i] ?? usage();
  else if (a === "--font") font = args[++i] ?? usage();
  else if (a === "--theme") theme = args[++i] ?? usage();
  else if (a === "--lang") lang = args[++i] ?? usage();
  else if (a === "--scale") scale = args[++i] ?? usage();
  else if (a === "--width") width = Number(args[++i] ?? usage());
  else if (a === "--height") height = Number(args[++i] ?? usage());
  else if (a === "--port") port = Number(args[++i] ?? usage());
  else if (a === "--timeout") timeoutSec = Number(args[++i] ?? usage());
  else if (a === "--eval") evalExpr = args[++i] ?? usage();
  else if (a.startsWith("-")) {
    console.error(`Unknown option: ${a}`);
    usage();
  } else {
    positional.push(a);
  }
}

if (positional.length < 1) usage();

function resolvePaperDir(input: string): string {
  const direct = resolve(input);
  if (existsSync(join(direct, "paper.pdf"))) return direct;
  const inScratch = join(repoRoot, "scratch", input);
  if (existsSync(join(inScratch, "paper.pdf"))) return inScratch;
  const dataDir = process.env.INFIARXIV_DATA_DIR || join(homedir(), "Library/Application Support/InfiArxiv");
  const inLib = join(dataDir, "library", input);
  if (existsSync(join(inLib, "paper.pdf"))) return inLib;
  throw new Error(`Could not find paper.pdf in '${input}', '${inScratch}', or '${inLib}'`);
}

async function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate port")));
        return;
      }
      const p = addr.port;
      srv.close(() => resolvePort(p));
    });
  });
}

function ensureRunnerBinary(): string {
  const swiftSrc = join(repoRoot, "scripts/harness/webkit-runner.swift");
  const binDir = join(repoRoot, "scratch/bin");
  const binPath = join(binDir, "webkit-runner");
  const needsBuild =
    !existsSync(binPath) || statSync(swiftSrc).mtimeMs > statSync(binPath).mtimeMs;
  if (needsBuild) {
    mkdirSync(binDir, { recursive: true });
    const res = spawnSync(
      "swiftc",
      ["-O", "-framework", "Cocoa", "-framework", "WebKit", swiftSrc, "-o", binPath],
      { stdio: "inherit" },
    );
    if (res.status !== 0) {
      throw new Error(`swiftc failed with status ${res.status}`);
    }
  }
  return binPath;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const paperDir = resolvePaperDir(positional[0]!);
mkdirSync(outDir, { recursive: true });

const t0 = performance.now();
const runnerBin = ensureRunnerBinary();
const listenPort = port > 0 ? port : await pickFreePort();
if (listenPort === 5173) {
  throw new Error("Refusing to use port 5173 (reserved for `mygo dev`); pass another --port.");
}

const viteLogPath = join(outDir, "vite.log");
const logFd = openSync(viteLogPath, "w");
const viteBin = join(repoRoot, "node_modules/.bin/vite");
const viteConfig = join(repoRoot, "scripts/harness/reader-vite.config.ts");

const vite = spawn(viteBin, ["--config", viteConfig, "--port", String(listenPort), "--strictPort"], {
  cwd: repoRoot,
  env: {
    ...process.env,
    INFIARXIV_HARNESS_PAPER_DIR: paperDir,
    INFIARXIV_HARNESS_PORT: String(listenPort),
  },
  stdio: ["ignore", logFd, logFd],
  detached: true,
});
closeSync(logFd);

let viteExited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
vite.on("exit", (code, signal) => {
  viteExited = { code, signal };
});

let cleanedUp = false;
function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  if (vite.pid && !viteExited) {
    try {
      process.kill(-vite.pid, "SIGTERM");
    } catch {
      try {
        vite.kill("SIGTERM");
      } catch {
        // already exited
      }
    }
  }
}

process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(143);
});

try {
  // Wait for Vite to become ready (up to 30s).
  const metaUrl = `http://127.0.0.1:${listenPort}/__paper/meta`;
  const readyDeadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < readyDeadline) {
    if (viteExited) {
      const log = existsSync(viteLogPath) ? readFileSync(viteLogPath, "utf8") : "";
      throw new Error(`Vite exited early (code=${viteExited.code}, signal=${viteExited.signal}):\n${log}`);
    }
    try {
      const resp = await fetch(metaUrl);
      if (resp.ok) {
        ready = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await sleep(150);
  }
  if (!ready) {
    const log = existsSync(viteLogPath) ? readFileSync(viteLogPath, "utf8") : "";
    throw new Error(`Timed out waiting for Vite on port ${listenPort}:\n${log}`);
  }

  const query = new URLSearchParams({
    page: String(page),
    mode,
    font,
    theme,
  });
  if (lang) query.set("lang", lang);
  if (scale) query.set("scale", scale);

  const pageUrl = `http://127.0.0.1:${listenPort}/scripts/harness/reader.html?${query.toString()}`;
  const pngPath = join(outDir, `page-${page}.png`);
  const jsonPath = join(outDir, `page-${page}.json`);

  const runnerArgs = [
    "--url", pageUrl,
    "--png", pngPath,
    "--json", jsonPath,
    "--width", String(width),
    "--height", String(height),
    "--timeout", String(timeoutSec),
  ];
  if (evalExpr) runnerArgs.push("--eval", evalExpr);

  const runRes = spawnSync(runnerBin, runnerArgs, { encoding: "utf8" });
  if (runRes.status !== 0) {
    throw new Error(
      `webkit-runner failed (status=${runRes.status}):\n${runRes.stderr || runRes.stdout}`,
    );
  }

  const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as Record<string, unknown>;
  const data = (evalExpr && parsed.result ? parsed.result : parsed) as Record<string, unknown>;
  const elapsedMs = Math.round(performance.now() - t0);

  console.log(
    JSON.stringify(
      {
        paperDir,
        page: data.page,
        numPages: data.numPages,
        scale: data.scale,
        mode: data.mode,
        font: data.font,
        theme: data.theme,
        language: data.language,
        hasCanvas: data.hasCanvas,
        canvasSize: data.canvasSize,
        trLayerFound: data.trLayerFound,
        expectedBlocksOnPage: data.expectedBlocksOnPage,
        blockCount: data.blockCount,
        strippedCount: data.strippedCount,
        overflowCount: data.overflowCount,
        magnifyCount: data.magnifyCount,
        errors: data.errors,
        ...(evalExpr ? { eval: parsed.eval } : {}),
        png: pngPath,
        json: jsonPath,
        elapsedMs,
      },
      null,
      2,
    ),
  );
} finally {
  cleanup();
}
