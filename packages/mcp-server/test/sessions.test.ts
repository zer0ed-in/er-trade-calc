// Build sessions (Discord uploads → code → MCP tools), the request queue, and the bot's command logic (no Discord needed).
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadGameData, loadLadderRuleset } from "@ertc/data";
import { CREDIT_LINE, type Build } from "@ertc/engine";
import { CODE_PATTERN, SessionError, SessionStore, limitsFromEnv } from "../src/sessions.ts";
import { Busy, Limiter } from "../src/limiter.ts";
import { endCommand, listCommand, resetCooldowns, statusText, uploadPairCommand, UPLOAD_COOLDOWN_MS } from "../src/bot-commands.ts";
import { createServer } from "../src/server.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const exported164 = readFileSync(ROOT + "fixtures/builds/planner-exports/dextra-erpvp-164.json", "utf8");
const exported138 = readFileSync(ROOT + "fixtures/builds/planner-exports/dextra-138.json", "utf8");
const summary = JSON.parse(readFileSync(ROOT + "fixtures/golden/summary.json", "utf8")).builds;
const B1 = summary["dextra-erpvp-164"] as Build;
const B2 = summary["dextra-138"] as Build;
const MIN = 60_000, HOUR = 3600_000;

const clock = () => {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
};

describe("SessionStore", () => {
  it("one session per user with exactly two builds (you, opponent); codes look like K7QX-92MD", () => {
    const s = new SessionStore();
    const session = s.upload("u1", B1, B2);
    expect(session.code).toMatch(CODE_PATTERN);
    expect(s.build(session.code.toLowerCase().replace("-", " "), "you").name).toBe(B1.name);
    expect(s.build(session.code, "opponent").name).toBe(B2.name);
    expect(s.size).toBe(1);
    expect(s.buildCount).toBe(2);
  });
  it("a new upload replaces both builds under a new code; the old code stops working", () => {
    const s = new SessionStore();
    const first = s.upload("u1", B1, B2);
    const second = s.upload("u1", B2, B1);
    expect(second.code).not.toBe(first.code);
    expect(() => s.get(first.code)).toThrow(/No session/);
    expect(s.build(second.code, "you").name).toBe(B2.name);
    expect(s.size).toBe(1);
  });
  it("15 minutes without use deletes it; any use (tool call or command) resets the timer", () => {
    const c = clock();
    const s = new SessionStore(undefined, c.now);
    const session = s.upload("u1", B1, B2);
    c.advance(14 * MIN);
    s.get(session.code); // a tool call
    c.advance(14 * MIN);
    expect(s.get(session.code).code).toBe(session.code);
    c.advance(15 * MIN);
    expect(() => s.get(session.code)).toThrow(/expired after 15 minutes/);
    expect(s.size).toBe(0);
  });
  it("6 hours after creation it ends however active it is", () => {
    const c = clock();
    const s = new SessionStore(undefined, c.now);
    const session = s.upload("u1", B1, B2);
    for (let i = 0; i < 6 * 6 - 1; i++) { c.advance(10 * MIN); s.get(session.code); }
    c.advance(10 * MIN);
    expect(() => s.get(session.code)).toThrow(/6-hour limit/);
  });
  it("refuses new sessions past the cap (existing users can still re-upload); sweep frees expired ones", () => {
    const c = clock();
    const s = new SessionStore({ maxSessions: 2, idleMs: 15 * MIN, maxAgeMs: 6 * HOUR }, c.now);
    s.upload("u1", B1, B2);
    s.upload("u2", B1, B2);
    expect(() => s.upload("u3", B1, B2)).toThrow(SessionError);
    expect(() => s.upload("u3", B1, B2)).toThrow(/full/);
    s.upload("u1", B2, B1); // replacing your own builds is always allowed
    expect(s.size).toBe(2);
    c.advance(16 * MIN);
    expect(s.upload("u3", B1, B2).owner).toBe("u3"); // expired ones were swept
    expect(s.size).toBe(1);
  });
  it("end deletes the builds", () => {
    const s = new SessionStore();
    const session = s.upload("u1", B1, B2);
    expect(s.end("u1")).toBe(true);
    expect(() => s.get(session.code)).toThrow(/No session/);
    expect(s.end("u1")).toBe(false);
  });
  it("limits come from Railway settings, with the agreed defaults", () => {
    expect(limitsFromEnv({})).toEqual({ maxSessions: 500, idleMs: 15 * MIN, maxAgeMs: 6 * HOUR });
    expect(limitsFromEnv({ MAX_SESSIONS: "50", SESSION_IDLE_MINUTES: "5" }).maxSessions).toBe(50);
    expect(() => limitsFromEnv({ MAX_SESSIONS: "lots" })).toThrow(/MAX_SESSIONS/);
  });
});

describe("Limiter", () => {
  it("runs at most maxRunning at once, queues maxQueue, and refuses the rest", async () => {
    const l = new Limiter({ maxRunning: 2, maxQueue: 2, waitMs: 1000 });
    let peak = 0, live = 0;
    const releases: (() => void)[] = [];
    const job = () => l.run(() => new Promise<void>((r) => { live++; peak = Math.max(peak, live); releases.push(() => { live--; r(); }); }));
    const jobs = [job(), job(), job(), job()];
    await expect(job()).rejects.toThrow(Busy);
    expect(l.stats).toMatchObject({ running: 2, waiting: 2 });
    while (releases.length || live) { await new Promise((r) => setTimeout(r, 1)); releases.shift()?.(); }
    await Promise.all(jobs);
    expect(peak).toBe(2);
    expect(l.stats).toMatchObject({ running: 0, waiting: 0 });
  });
  it("a request waiting longer than waitMs gets Busy", async () => {
    const l = new Limiter({ maxRunning: 1, maxQueue: 5, waitMs: 20 });
    let release!: () => void;
    const first = l.run(() => new Promise<void>((r) => { release = r; }));
    await expect(l.run(async () => {})).rejects.toThrow(/busy/);
    release();
    await first;
    expect(l.stats.running).toBe(0);
  });
});

describe("bot commands", () => {
  const data = loadGameData();
  const ruleset = loadLadderRuleset();
  beforeEach(resetCooldowns);
  const ok = (text: string, name: string) => ({ text, sizeBytes: text.length, name });
  it("upload form: both exports → code, you + opponent with rune levels, how to use it, credit line (links not unfurled)", () => {
    const c = clock();
    const ctx = { data, ruleset, store: new SessionStore(undefined, c.now), now: c.now };
    const r = uploadPairCommand(ctx, "u1", { you: ok(exported164, "dextra-erpvp-164.json"), opponent: ok(exported138, "dextra-138.json") });
    expect(r.ok).toBe(true);
    expect(r.text).toMatch(/^Code \*\*[A-Z2-9]{4}-[A-Z2-9]{4}\*\*\nYou: dextra_erpvp_164 \(RL 164\)\nOpponent: dextra_138 \(RL 138\)/);
    expect(r.text).toMatch(/Tell your AI: "use er-trade-calc code [A-Z2-9]{4}-[A-Z2-9]{4}"/);
    expect(r.text).not.toMatch(/Heavy Knight/); // rune level only (zer0)
    expect(r.text).toMatch(/Note \(you\): rune level 164 is legal on PSN only \(99 vigor, no Rune Arcs there\); on PC the ladder needs 125/); // a note, not a refusal
    expect(r.text).toContain("Emilia (sovietspaceship)"); // credit stays (rule 9) …
    expect(r.text.match(/https?:\/\//g)!.length).toBe(r.text.match(/<https?:\/\//g)!.length); // … with links in <…>
    const s = ctx.store.ofOwner("u1")!;
    expect(s.you).toEqual(B1); // the short neutral build, not the 250 KB export
    expect(s.opponent).toEqual(B2);
    expect(JSON.stringify(s.you).length).toBeLessThan(2000);
  });
  it("all or nothing: one bad, oversized or unreadable file saves neither, and says which one and why", () => {
    const ctx = { data, ruleset, store: new SessionStore() };
    const bad = uploadPairCommand(ctx, "u1", { you: ok(exported164, "a.json"), opponent: ok("{nope", "b.json") });
    expect(bad.ok).toBe(false);
    expect(bad.text).toMatch(/Opponent's build \(b.json\): Build isn't valid JSON/);
    expect(bad.text).toMatch(/Nothing was saved/);
    expect(ctx.store.ofOwner("u1")).toBeUndefined();
    const big = uploadPairCommand(ctx, "u1", { you: { sizeBytes: 3 * 1024 * 1024, name: "big.json" }, opponent: ok(exported138, "b.json") });
    expect(big.text).toMatch(/Your build \(big.json\) is over 2 MB/);
    const notBuild = uploadPairCommand(ctx, "u1", { you: ok(exported164, "a.json"), opponent: ok('{"hello":1}', "c.json") });
    expect(notBuild.ok).toBe(false);
    expect(notBuild.text).toMatch(/Opponent's build \(c.json\)/);
    expect(ctx.store.size).toBe(0);
  });
  it("one upload per 10 s per user (a failed upload doesn't count)", () => {
    const c = clock();
    const ctx = { data, ruleset, store: new SessionStore(undefined, c.now), now: c.now };
    const pair = { you: ok(exported164, "a.json"), opponent: ok(exported138, "b.json") };
    expect(uploadPairCommand(ctx, "u1", pair).ok).toBe(true);
    const again = uploadPairCommand(ctx, "u1", pair);
    expect(again.ok).toBe(false);
    expect(again.text).toMatch(/One upload every 10 seconds/);
    c.advance(UPLOAD_COOLDOWN_MS);
    expect(uploadPairCommand(ctx, "u1", pair).ok).toBe(true);
    expect(uploadPairCommand(ctx, "u2", { ...pair, opponent: ok("{nope", "b.json") }).ok).toBe(false);
    expect(uploadPairCommand(ctx, "u2", pair).ok).toBe(true);
  });
  it("status: Available / Busy / Down with the agreed fields", () => {
    const base = { ok: true, sessions: 12, maxSessions: 500, builds: 20, workers: 2, busy: 1, waiting: 0, avgMsLastHour: 140, callsLastHour: 312, discordPingMs: 85, startedAt: 0, patch: "1.17", version: "56167b71a3" };
    const t = statusText(base, 3 * 3600_000 + 12 * 60_000);
    expect(t).toMatch(/ER Trade Calc: Available/);
    expect(t).toMatch(/Players with builds: \*\*12 \/ 500\*\*/);
    expect(t).toMatch(/Up 3 h 12 m · patch 1.17 · version 56167b7/);
    expect(t).toMatch(/Avg calculation \(last hour\): \*\*140 ms\*\*/);
    expect(t).toMatch(/<t:\d+:R>/);
    expect(t).toContain("Emilia (sovietspaceship)");
    expect(statusText({ ...base, busy: 2 })).toMatch(/Busy/);
    expect(statusText({ ...base, waiting: 3 })).toMatch(/Busy/);
    expect(statusText({ ...base, ok: false })).toMatch(/Down/);
  });
  it("list and end", () => {
    const ctx = { data, ruleset, store: new SessionStore() };
    expect(listCommand(ctx, "u1")).toMatch(/no builds/);
    uploadPairCommand(ctx, "u1", { you: ok(exported164, "a.json"), opponent: ok(exported138, "b.json") });
    expect(listCommand(ctx, "u1")).toMatch(/Code \*\*.{9}\*\*\nYou: dextra_erpvp_164 \(RL 164\)\nOpponent: dextra_138 \(RL 138\)/);
    expect(endCommand(ctx, "u1")).toMatch(/builds are deleted/);
    expect(listCommand(ctx, "u1")).toMatch(/no builds/);
  });
});

describe("MCP tools with session codes", () => {
  const Text = (r: unknown) => (r as { content: { text: string }[] }).content;
  const connect = async (opts: Parameters<typeof createServer>[0]) => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createServer(opts).connect(st);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(ct);
    return client;
  };
  it("the code alone fills you and opponent in every tool; get_session shows both; using the code is activity", async () => {
    const c = clock();
    const store = new SessionStore(undefined, c.now);
    const code = store.upload("u1", B1, B2).code;
    const client = await connect({ sessions: store });
    const gs = await client.callTool({ name: "get_session", arguments: { code } });
    expect(Text(gs)[0]!.text).toMatch(/You: dextra_erpvp_164 \(Heavy Knight, RL 164\)\nOpponent: dextra_138 \(Heavy Knight, RL 138\)/);
    c.advance(14 * MIN);
    const sum = JSON.parse(Text(await client.callTool({ name: "build_summary", arguments: { code } }))[1]!.text);
    expect(sum.loadouts[0].maxHp).toBe(2402); // one-build tool: the code means your build
    c.advance(14 * MIN); // still alive: the summary call 14 min ago was activity
    const hit = await client.callTool({ name: "compute_hit", arguments: { code, attackA: { attack: "1h R1 1" }, ignoreRules: true } });
    expect(hit.isError).toBeFalsy();
    const direct = await client.callTool({ name: "compute_hit", arguments: { buildA: B1, buildB: B2, attackA: { attack: "1h R1 1" }, ignoreRules: true } });
    expect(Text(hit)[1]!.text).toBe(Text(direct)[1]!.text); // A = you, B = opponent
    const opp = JSON.parse(Text(await client.callTool({ name: "build_summary", arguments: { build: `${code} opponent` } }))[1]!.text);
    const oppDirect = JSON.parse(Text(await client.callTool({ name: "build_summary", arguments: { build: B2 } }))[1]!.text);
    expect(opp.loadouts[0].maxHp).toBe(oppDirect.loadouts[0].maxHp);
    c.advance(16 * MIN);
    const gone = await client.callTool({ name: "get_session", arguments: { code } });
    expect(gone.isError).toBe(true);
    expect(Text(gone)[0]!.text).toMatch(/expired after 15 minutes/);
    await client.close();
  });
  it("a code works as a build argument too: bare (takes the argument's role), lower case, 'you'/'opponent'/'1'/'2'", async () => {
    const store = new SessionStore();
    const code = store.upload("u1", B1, B2).code;
    const client = await connect({ sessions: store });
    const hp = async (build: string) => JSON.parse(Text(await client.callTool({ name: "build_summary", arguments: { build } }))[1]!.text).loadouts[0].maxHp;
    expect(await hp(code)).toBe(2402);
    expect(await hp(code.toLowerCase().replace("-", ""))).toBe(2402);
    expect(await hp(`${code} you`)).toBe(2402);
    expect(await hp(`${code}:1`)).toBe(2402);
    expect(await hp(`${code} opponent`)).toBe(await hp(`${code} 2`));
    const wrong = await client.callTool({ name: "build_summary", arguments: { build: `${code} duels` } });
    expect(Text(wrong)[0]!.text).toMatch(/use "....-.... you" or "....-.... opponent"/);
    const pair = await client.callTool({ name: "compute_hit", arguments: { buildA: code, buildB: code, attackA: { attack: "1h R1 1" }, ignoreRules: true } });
    const byCode = await client.callTool({ name: "compute_hit", arguments: { code, attackA: { attack: "1h R1 1" }, ignoreRules: true } });
    expect(Text(pair)[1]!.text).toBe(Text(byCode)[1]!.text); // bare code in buildB = the opponent
    await client.close();
  });
  it("no builds at all: the error tells the AI how to get a code (with the install link on the hosted server)", async () => {
    const client = await connect({ sessions: new SessionStore(), uploadHelpUrl: "https://example.test/discord" });
    const r = await client.callTool({ name: "compute_trade", arguments: { attackA: { attack: "2h R1 1" }, attackB: { attack: "2h R1 1" } } });
    expect(r.isError).toBe(true);
    expect(Text(r)[0]!.text).toMatch(/needs two builds \(buildA, buildB\).*Pass `code`.*https:\/\/example.test\/discord.*\/ertc build upload/);
    // Before any tool call, the AI already knows how to get a code (zer0's test 7.1), and not to web-search game numbers (6.1).
    expect(client.getInstructions()).toMatch(/no code yet, tell them exactly this: To get a code: add the ER Trade Calc app in Discord \(https:\/\/example.test\/discord\), run \/ertc build upload/);
    expect(client.getInstructions()).toMatch(/don't search the web/);
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === "compute_trade")!.inputSchema.properties!.code).toMatchObject({ description: expect.stringMatching(/No code yet\? To get a code: .*example.test\/discord/) });
    const one = await client.callTool({ name: "build_summary", arguments: {} });
    expect(Text(one)[0]!.text).toMatch(/needs a build \(build\)/);
    await client.close();
  });
  it("without a store (local stdio) a code is a clear error; inline builds still work", async () => {
    const client = await connect(undefined);
    for (const args of [{ code: "ABCD-EFGH" }, { build: "ABCD-EFGH" }, { build: { code: "ABCD-EFGH" } }]) {
      const r = await client.callTool({ name: "build_summary", arguments: args });
      expect(Text(r)[0]!.text).toMatch(/only work on the hosted server/);
    }
    expect((await client.callTool({ name: "build_summary", arguments: { build: B1 } })).isError).toBeFalsy();
    await client.close();
  });
});

describe("Discord command and upload form (built and validated by discord.js; the real check is in Discord)", () => {
  it("/ertc has build upload|list|end and status — no remove, no file options on the command", async () => {
    const { command } = await import("../src/discord.ts");
    const j = command.toJSON() as { name: string; options: { name: string; options?: { name: string; options?: unknown[] }[] }[] };
    expect(j.name).toBe("ertc");
    const build = j.options.find((o) => o.name === "build")!;
    expect(build.options!.map((o) => o.name)).toEqual(["upload", "list", "end"]);
    expect(build.options!.find((o) => o.name === "upload")!.options ?? []).toEqual([]);
    expect(j.options.map((o) => o.name)).toContain("status");
  });
  it("the form: explanation + two required single .json boxes, 'you' and 'opponent'", async () => {
    const { uploadModal } = await import("../src/discord.ts");
    const j = JSON.stringify(uploadModal().toJSON());
    expect(j).toMatch(/yours.*your opponent's/);
    for (const id of ["you", "opponent"]) expect(j).toMatch(new RegExp(`"custom_id":"${id}"[^}]*"min_values":1[^}]*"max_values":1|"min_values":1[^}]*"custom_id":"${id}"`));
    expect(j.match(/"file_types":\[".json"\]/g)).toHaveLength(2);
    expect(j.match(/"required":true/g)).toHaveLength(2);
  });
});
