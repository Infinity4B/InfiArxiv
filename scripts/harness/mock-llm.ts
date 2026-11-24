// Local OpenAI-compatible mock LLM server (streaming SSE + non-streaming JSON)
// for testing InfiArxiv's translation engine and dev app without spending API keys.
//
// Echoes each <seg id="N">...</seg> from the user prompt verbatim (or with --prefix).
// Compatible with internal/llm (OpenAI format) and internal/engine.
//
// Usage:
//   npm run harness:mock-llm -- [--port 18080] [--host 127.0.0.1] [--prefix "[译] "]
//                               [--model mock-model] [--chunk-size 64] [--delay-ms 0]
//                               [--drop 3,7] [--quiet]
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

let host = "127.0.0.1";
let port = 18080;
let prefix = "";
let modelName = "mock-model";
let chunkSize = 64;
let delayMs = 0;
let quiet = false;
const dropOnce = new Set<number>();

function usage(): never {
  console.error(
    "Usage: npm run harness:mock-llm -- [--port 18080] [--host 127.0.0.1] [--prefix <str>] [--model <id>] [--chunk-size <n>] [--delay-ms <ms>] [--drop <id,id>] [--quiet]",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "-h" || a === "--help") usage();
  else if (a === "--host") host = args[++i] ?? usage();
  else if (a === "--port") port = Number(args[++i] ?? usage());
  else if (a === "--prefix") prefix = args[++i] ?? usage();
  else if (a === "--model") modelName = args[++i] ?? usage();
  else if (a === "--chunk-size") chunkSize = Math.max(1, Number(args[++i] ?? usage()));
  else if (a === "--delay-ms") delayMs = Math.max(0, Number(args[++i] ?? usage()));
  else if (a === "--drop") {
    for (const part of (args[++i] ?? "").split(",")) {
      const n = Number(part.trim());
      if (part.trim() !== "" && Number.isInteger(n)) dropOnce.add(n);
    }
  } else if (a === "--quiet") quiet = true;
  else {
    console.error(`Unknown option: ${a}`);
    usage();
  }
}

interface ChatMessage {
  role: string;
  content: string | { type?: string; text?: string }[];
}

interface ChatRequest {
  model?: string;
  messages?: ChatMessage[];
  stream?: boolean;
}

function messageText(m: ChatMessage): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  }
  return "";
}

const SEG_RE = /<seg\s+id="?(\d+)"?([^>]*)>([\s\S]*?)<\/seg>/g;

function buildReply(userContent: string): { text: string; segCount: number; dropped: number[] } {
  const matches = [...userContent.matchAll(SEG_RE)];
  if (matches.length === 0) {
    if (/\bOK\b/.test(userContent) && userContent.length < 160) {
      return { text: "OK", segCount: 0, dropped: [] };
    }
    return { text: `${prefix || "[mock] "}${userContent.trim().slice(0, 200)}`, segCount: 0, dropped: [] };
  }

  const out: string[] = [];
  const dropped: number[] = [];
  for (const m of matches) {
    const id = Number(m[1]!);
    const attrs = m[2] ?? "";
    const body = m[3] ?? "";
    if (dropOnce.has(id)) {
      dropOnce.delete(id);
      dropped.push(id);
      continue;
    }
    let translated: string;
    if (!prefix) {
      translated = body;
    } else if (attrs.includes('lines="preserve"') || body.trim().includes("\n")) {
      translated = body
        .split("\n")
        .map((line) => (line.trim() ? `${prefix}${line}` : line))
        .join("\n");
    } else {
      translated = `${prefix}${body.trim()}`;
    }
    out.push(`<seg id="${id}">${translated}</seg>`);
  }
  return { text: out.join("\n") + "\n", segCount: out.length, dropped };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let requestCount = 0;

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${host}`);
  const path = url.pathname;

  if (req.method === "GET" && path === "/health") {
    return sendJson(res, 200, { ok: true, requests: requestCount, model: modelName, prefix });
  }

  if (req.method === "GET" && (path === "/models" || path === "/v1/models")) {
    return sendJson(res, 200, {
      object: "list",
      data: [{ id: modelName, object: "model", owned_by: "mock" }],
    });
  }

  if (req.method === "POST" && (path === "/chat/completions" || path === "/v1/chat/completions")) {
    requestCount++;
    const reqId = `mock-${requestCount}`;
    let parsed: ChatRequest;
    try {
      parsed = JSON.parse(await readBody(req)) as ChatRequest;
    } catch {
      return sendJson(res, 400, { error: { message: "invalid JSON body" } });
    }
    const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
    const lastUser = [...msgs].reverse().find((m) => m.role === "user");
    const userContent = lastUser ? messageText(lastUser) : "";
    const totalPromptChars = msgs.reduce((n, m) => n + messageText(m).length, 0);
    const { text, segCount, dropped } = buildReply(userContent);
    const model = parsed.model || modelName;
    const promptTokens = Math.max(1, Math.ceil(totalPromptChars / 4));
    const completionTokens = Math.max(1, Math.ceil(text.length / 4));
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    };

    if (!quiet) {
      console.error(
        `[mock-llm] #${requestCount} ${path} model=${model} stream=${parsed.stream !== false} segs=${segCount}${dropped.length ? ` dropped=${dropped.join(",")}` : ""} chars=${text.length}`,
      );
    }

    if (parsed.stream === false) {
      return sendJson(res, 200, {
        id: reqId,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: text },
            finish_reason: "stop",
          },
        ],
        usage,
      });
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    const chars = Array.from(text);
    for (let i = 0; i < chars.length; i += chunkSize) {
      if (res.writableEnded || req.destroyed) return;
      const piece = chars.slice(i, i + chunkSize).join("");
      const chunk = {
        id: reqId,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      if (delayMs > 0) await sleep(delayMs);
    }

    if (!res.writableEnded && !req.destroyed) {
      const doneChunk = {
        id: reqId,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage,
      };
      res.write(`data: ${JSON.stringify(doneChunk)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    }
    return;
  }

  sendJson(res, 404, { error: { message: `not found: ${req.method} ${path}` } });
});

server.listen(port, host, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  console.log(`mock-llm listening on http://${host}:${actualPort} (model=${modelName}${prefix ? `, prefix=${JSON.stringify(prefix)}` : ""})`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
