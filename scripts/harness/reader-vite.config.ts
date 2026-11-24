// Dedicated Vite config for the WebKit reader harness.
// Leaves the root vite.config.ts and index.html untouched.
import { existsSync, readdirSync, readFileSync, statSync, createReadStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { defineConfig, type Plugin } from "vite";

const repoRoot = resolve(import.meta.dirname, "../..");
const mygoPath = resolve(repoRoot, "src/mygo.ts");
const stubPath = resolve(repoRoot, "scripts/harness/mygo-stub.ts");

function paperDirFromEnv(): string {
  const dir = process.env.INFIARXIV_HARNESS_PAPER_DIR;
  if (!dir) throw new Error("INFIARXIV_HARNESS_PAPER_DIR is not set");
  return resolve(dir);
}

function findTranslationFile(dir: string, requestedLang: string): { path: string; language: string } | null {
  if (requestedLang) {
    const p = join(dir, `translation.${requestedLang}.json`);
    return existsSync(p) ? { path: p, language: requestedLang } : null;
  }
  const files = readdirSync(dir)
    .filter((f) => f.startsWith("translation.") && f.endsWith(".json"))
    .sort();
  if (!files.length) return null;
  const picked = files.includes("translation.zh-Hans.json") ? "translation.zh-Hans.json" : files[0]!;
  return {
    path: join(dir, picked),
    language: picked.slice("translation.".length, -".json".length),
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

function mygoStubPlugin(): Plugin {
  return {
    name: "infiarxiv-harness-mygo-stub",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer) return null;
      if (
        source === "./mygo" ||
        source === "./mygo.ts" ||
        source.endsWith("/src/mygo") ||
        source.endsWith("/src/mygo.ts")
      ) {
        const candidate = resolve(dirname(importer), source.endsWith(".ts") ? source : `${source}.ts`);
        if (candidate === mygoPath) return stubPath;
      }
      return null;
    },
  };
}

function paperServerPlugin(): Plugin {
  return {
    name: "infiarxiv-harness-paper-server",
    configureServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (!url.pathname.startsWith("/__paper/")) return next();

        let dir: string;
        try {
          dir = paperDirFromEnv();
        } catch (err) {
          return sendJson(res, 500, { error: String(err) });
        }

        if (url.pathname === "/__paper/paper.pdf") {
          const pdfPath = join(dir, "paper.pdf");
          if (!existsSync(pdfPath)) return sendJson(res, 404, { error: `Missing ${pdfPath}` });
          const st = statSync(pdfPath);
          res.writeHead(200, {
            "Content-Type": "application/pdf",
            "Content-Length": String(st.size),
            "Cache-Control": "no-store",
          });
          createReadStream(pdfPath).pipe(res);
          return;
        }

        if (url.pathname === "/__paper/meta") {
          const requestedLang = url.searchParams.get("lang") ?? "";
          const layoutPath = join(dir, "layout.json");
          const hasLayout = existsSync(layoutPath);
          const trInfo = findTranslationFile(dir, requestedLang);
          let blocks = 0;
          let pages = 0;
          if (hasLayout) {
            const layout = JSON.parse(readFileSync(layoutPath, "utf8")) as { pages?: unknown[]; blocks?: unknown[] };
            blocks = layout.blocks?.length ?? 0;
            pages = layout.pages?.length ?? 0;
          }
          let translatedBlocks = 0;
          if (trInfo) {
            const tr = JSON.parse(readFileSync(trInfo.path, "utf8")) as { items?: Record<string, string> };
            translatedBlocks = Object.values(tr.items ?? {}).filter((v) => typeof v === "string" && v.length > 0).length;
          }
          return sendJson(res, 200, {
            ok: true,
            paperDir: dir,
            hasPdf: existsSync(join(dir, "paper.pdf")),
            hasLayout,
            hasTranslation: Boolean(trInfo),
            language: trInfo?.language ?? requestedLang,
            pages,
            blocks,
            translatedBlocks,
          });
        }

        if (url.pathname === "/__paper/paragraphs") {
          const requestedLang = url.searchParams.get("lang") ?? "";
          const layoutPath = join(dir, "layout.json");
          if (!existsSync(layoutPath)) return sendJson(res, 404, { error: `Missing ${layoutPath}` });
          const layout = JSON.parse(readFileSync(layoutPath, "utf8")) as {
            pages: { w: number; h: number }[];
            blocks: unknown[];
          };
          const trInfo = findTranslationFile(dir, requestedLang);
          const items: { id: number; text: string }[] = [];
          let failed: number[] = [];
          let complete = true;
          if (trInfo) {
            const tr = JSON.parse(readFileSync(trInfo.path, "utf8")) as {
              items?: Record<string, string>;
              failed?: number[];
              complete?: boolean;
            };
            for (const [k, v] of Object.entries(tr.items ?? {})) {
              if (typeof v === "string" && v.length > 0) items.push({ id: Number(k), text: v });
            }
            if (Array.isArray(tr.failed)) failed = tr.failed;
            if (typeof tr.complete === "boolean") complete = tr.complete;
          }
          return sendJson(res, 200, {
            pages: layout.pages,
            blocks: layout.blocks,
            items,
            failed,
            complete,
          });
        }

        return sendJson(res, 404, { error: `Unknown harness endpoint: ${url.pathname}` });
      });
    },
  };
}

export default defineConfig({
  root: repoRoot,
  plugins: [mygoStubPlugin(), paperServerPlugin()],
  server: {
    host: "127.0.0.1",
    port: Number(process.env.INFIARXIV_HARNESS_PORT) || 15173,
    strictPort: true,
    watch: { ignored: ["**/.mygo/**", "**/build/**", "**/scratch/**"] },
  },
});
