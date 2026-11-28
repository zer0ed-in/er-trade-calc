// Hosted MCP over Streamable HTTP: POST /mcp (a fresh server+transport per request), GET /health, GET /discord (install link).
// No auth (read-only calculator). Light per-IP rate limit and a request queue. No CDN caching (POST + streaming).
// Holds Discord build sessions in memory (docs/08 D21): run exactly one instance. The Discord bot starts when DISCORD_TOKEN is set.
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadGameData } from "@ertc/data";
import { createServer, selfTest } from "./server.ts";
import { limitsFromEnv, SessionStore } from "./sessions.ts";
import { poolFromEnv, WorkerPool } from "./pool.ts";

const PORT = Number(process.env.PORT ?? 3000);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // two builds inline fit easily
const RATE = { windowMs: 60_000, max: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 60) };

// Health is computed once at startup: 200 only after data is loaded and the engine self-test passes (docs/02).
const health = selfTest();
console.log(`er-trade-calc: ${health.detail}`);

const sessions = new SessionStore(limitsFromEnv());
// Tool calculations run on worker threads; the main thread keeps answering HTTP, /health and Discord during heavy bursts.
const pool = new WorkerPool(poolFromEnv());
await pool.ready();
console.log(`er-trade-calc: ${pool.settings.maxRunning} calculation workers ready`);
setInterval(() => sessions.sweep(), 60_000).unref();
const startedAt = Date.now();
// Real bot state for /health: a bad token must not look like a running bot.
let discordBot: "off" | "starting" | "ready" | `failed: ${string}` = process.env.DISCORD_TOKEN ? "starting" : "off";
// Short link /discord → the bot's install page (zer0, 2026-11-28): easy to read out, and if the Discord app is ever recreated only
// this changes, not every pin and profile. Built from the bot's application id once it's ready; DISCORD_INSTALL_URL overrides it.
let installUrl: string | undefined = process.env.DISCORD_INSTALL_URL || undefined;
/** Where the AI sends a player who has no code yet (shown in tool errors). */
const uploadHelpUrl = process.env.PUBLIC_URL ? `${process.env.PUBLIC_URL.replace(/\/$/, "")}/discord` : undefined;
if (process.env.DISCORD_TOKEN) {
  // Imported only when configured, so the MCP server runs without discord.js being reachable.
  const { startBot } = await import("./discord.ts");
  const status = () => {
    const w = pool.stats();
    return {
      ok: health.ok, sessions: sessions.size, maxSessions: sessions.limits.maxSessions, builds: sessions.buildCount,
      workers: w.workers, busy: w.busy, waiting: w.waiting, avgMsLastHour: w.avgMsLastHour, callsLastHour: w.callsLastHour,
      startedAt, patch: loadGameData().patch, version: process.env.RAILWAY_GIT_COMMIT_SHA ?? null,
    };
  };
  startBot({ token: process.env.DISCORD_TOKEN, guildId: process.env.DISCORD_GUILD_ID, store: sessions, status, onReady: (applicationId) => { discordBot = "ready"; installUrl ??= `https://discord.com/oauth2/authorize?client_id=${applicationId}`; } }).catch((e) => {
    discordBot = `failed: ${(e as { code?: string }).code ?? (e as Error).message}`;
    console.error("Discord bot failed to start:", e);
  });
}

const hits = new Map<string, { count: number; resetAt: number }>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || entry.resetAt <= now) {
    hits.set(ip, { count: 1, resetAt: now + RATE.windowMs });
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    return false;
  }
  entry.count++;
  return entry.count > RATE.max;
}
const clientIp = (req: IncomingMessage) => (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";

class BodyTooLarge extends Error {}
/** Past this, stop draining and drop the connection (no answer): protects the server from endless uploads. */
const HARD_CAP_BYTES = 16 * 1024 * 1024;

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      // Over the limit: keep reading but discard, so the client finishes sending and can read the 413
      // (answering mid-upload makes the client's write fail before it sees the answer).
      if (size > HARD_CAP_BYTES) req.destroy();
      else if (size > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; }
      else chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) return reject(new BodyTooLarge(`body over ${MAX_BODY_BYTES / 1024 / 1024} MB`));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
    // Destroyed (hard cap) or client gone before the end: settle so the handler doesn't wait forever (no-op after resolve).
    req.on("close", () => reject(new Error("connection closed before the request finished")));
  });
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

const http = createHttpServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, health.ok ? 200 : 503, { ok: health.ok, detail: health.detail, sessions: { active: sessions.size, max: sessions.limits.maxSessions }, workers: pool.stats(), discordBot });
  }
  if (req.method === "GET" && url.pathname === "/discord") {
    if (!installUrl) return json(res, 503, { error: "The Discord bot isn't running right now; try again in a minute." });
    res.writeHead(302, { location: installUrl, "cache-control": "no-store" });
    return res.end();
  }
  if (url.pathname !== "/mcp") return json(res, 404, { error: "not found" });
  if (req.method !== "POST") return json(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: POST only)" }, id: null });
  if (!health.ok) return json(res, 503, { jsonrpc: "2.0", error: { code: -32000, message: health.detail }, id: null });
  if (rateLimited(clientIp(req))) return json(res, 429, { jsonrpc: "2.0", error: { code: -32000, message: "Too many requests — try again in a minute" }, id: null });

  let body: unknown;
  try {
    body = await readJson(req);
  } catch (e) {
    if (e instanceof BodyTooLarge) {
      return json(res, 413, { jsonrpc: "2.0", error: { code: -32600, message: `Request too large (${e.message}). Send the planner export once, then reuse the short build that build_summary returns.` }, id: null });
    }
    return json(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: `Parse error: ${(e as Error).message}` }, id: null });
  }
  try {
    // Protocol work stays here; each tool's calculation goes to the pool (queued there: "busy" when full or after the wait limit).
    const server = createServer({ sessions, ...(uploadHelpUrl && { uploadHelpUrl }), dispatch: (tool, args) => pool.call(tool, args) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    console.error("MCP request failed:", e); // log the full error; the client gets a generic one
    if (!res.headersSent) json(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  }
});

http.listen(PORT, () => console.log(`er-trade-calc MCP (Streamable HTTP) on :${PORT} — POST /mcp, GET /health`));
