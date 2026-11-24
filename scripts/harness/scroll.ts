// Launches Vite with the mygo.ts stub plugin in the background, compiles (if
// needed) and runs the offscreen Swift WKWebView runner against a paper
// directory to measure frame-by-frame scrolling performance and method timings,
// then prints a JSON summary and cleans up Vite on exit or error.
//
// Usage:
//   npm run harness:scroll -- <paperDir|id> [options]
// Options:
//   --mode <mode>           split | original | translated (default: split)
//   --input <kind>          wheel | scroll (default: wheel)
//   --step <px>             Vertical pixels scrolled per frame (default: 40)
//   --frames <N>            Number of frames to scroll (default: 300)
//   --font <family>         songti | heiti (default: songti)
//   --theme <theme>         light | dark | system (default: light)
//   --lang <tag>            Translation language tag (auto-detected if omitted)
//   --scale <num>           Fixed PDF zoom scale (default: fit width)
//   --width <px>            WebView viewport width (default: 1400)
//   --height <px>           WebView viewport height (default: 900)
//   --out <dir>             Output directory (default: scratch/scroll-out)
//   --top <N>               Number of top methods to print in summary (default: 20)
//   --port <port>           Vite server port (default: ephemeral free port, never 5173)
//   --timeout <sec>         Wait timeout in seconds (default: 60)
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../..");

function usage(): never {
  console.error(
    "Usage: npm run harness:scroll -- <paperDir|id> [--mode split|original|translated] [--input wheel|scroll] [--step 40] [--frames 300] [--font songti|heiti] [--theme light|dark|system] [--lang <tag>] [--scale <num>] [--width 1400] [--height 900] [--out scratch/scroll-out] [--top 20] [--port <port>] [--timeout 60]",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const positional: string[] = [];
let mode = "split";
let input = "wheel";
let step = 40;
let frames = 300;
let font = "songti";
let theme = "light";
let lang = "";
let scale = "";
let width = 1400;
let height = 900;
let outDir = join(repoRoot, "scratch/scroll-out");
let topN = 20;
let port = 0;
let timeoutSec = 60;

for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "-h" || a === "--help") usage();
  else if (a === "--mode") mode = args[++i] ?? usage();
  else if (a === "--input") input = args[++i] ?? usage();
  else if (a === "--step") step = Number(args[++i] ?? usage());
  else if (a === "--frames") frames = Number(args[++i] ?? usage());
  else if (a === "--font") font = args[++i] ?? usage();
  else if (a === "--theme") theme = args[++i] ?? usage();
  else if (a === "--lang") lang = args[++i] ?? usage();
  else if (a === "--scale") scale = args[++i] ?? usage();
  else if (a === "--width") width = Number(args[++i] ?? usage());
  else if (a === "--height") height = Number(args[++i] ?? usage());
  else if (a === "--out") outDir = resolve(args[++i] ?? usage());
  else if (a === "--top") topN = Number(args[++i] ?? usage());
  else if (a === "--port") port = Number(args[++i] ?? usage());
  else if (a === "--timeout") timeoutSec = Number(args[++i] ?? usage());
  else if (a.startsWith("-")) {
    console.error(`Unknown option: ${a}`);
    usage();
  } else {
    positional.push(a);
  }
}

if (positional.length < 1) usage();

function resolvePaperDir(inputDir: string): string {
  const direct = resolve(inputDir);
  if (existsSync(join(direct, "paper.pdf"))) return direct;
  const inScratch = join(repoRoot, "scratch", inputDir);
  if (existsSync(join(inScratch, "paper.pdf"))) return inScratch;
  const dataDir = process.env.INFIARXIV_DATA_DIR || join(homedir(), "Library/Application Support/InfiArxiv");
  const inLib = join(dataDir, "library", inputDir);
  if (existsSync(join(inLib, "paper.pdf"))) return inLib;
  throw new Error(`Could not find paper.pdf in '${inputDir}', '${inScratch}', or '${inLib}'`);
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
    mode,
    input,
    step: String(step),
    frames: String(frames),
    font,
    theme,
  });
  if (lang) query.set("lang", lang);
  if (scale) query.set("scale", scale);

  const pageUrl = `http://127.0.0.1:${listenPort}/scripts/harness/scroll.html?${query.toString()}`;
  const jsonPath = join(outDir, `scroll-${mode}-${input}.json`);

  const runnerArgs = [
    "--url", pageUrl,
    "--json", jsonPath,
    "--width", String(width),
    "--height", String(height),
    "--timeout", String(timeoutSec),
  ];

  const runRes = spawnSync(runnerBin, runnerArgs, { encoding: "utf8" });
  if (runRes.status !== 0) {
    throw new Error(
      `webkit-runner failed (status=${runRes.status}):\n${runRes.stderr || runRes.stdout}`,
    );
  }

  const data = JSON.parse(readFileSync(jsonPath, "utf8")) as {
    methods?: { name: string; calls: number; totalMs: number; maxMs: number; avgMs: number }[];
    [k: string]: unknown;
  };
  const elapsedMs = Math.round(performance.now() - t0);
  const methods = Array.isArray(data.methods) ? data.methods.slice(0, topN) : [];

  console.log(
    JSON.stringify(
      {
        paperDir,
        ...data,
        methods,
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
