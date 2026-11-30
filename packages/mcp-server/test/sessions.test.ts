// Build sessions (Discord uploads → code → MCP tools), the request queue, and the bot's command logic (no Discord needed).
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadGameData, loadLadderRuleset } from "@ertc/data";
import { CREDIT_LINE, type Build } from "@ertc/engine";
import { buildFingerprint, CODE_PATTERN, MAX_VERSIONS, SessionError, SessionStore, limitsFromEnv } from "../src/sessions.ts";
import { Busy, Limiter } from "../src/limiter.ts";
import { endCommand, listCommand, resetCooldowns, statusText, uploadPairCommand, UPLOAD_COOLDOWN_MS } from "../src/bot-commands.ts";
import { createServer, toolHandlers } from "../src/server.ts";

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
    const { code } = ctx.store.ofOwner("u1")!;
    ctx.store.saveVersion(code, "you", { ...B1, stats: { ...B1.stats, vig: 50 } }, 1, ["vig: 97 → 50"]);
    expect(listCommand(ctx, "u1")).toMatch(/\nYou: dextra_erpvp_164 \(RL \d+\) · v2, 2 versions kept\nOpponent: dextra_138 \(RL 138\)\n/);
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
    expect(Text(gs)[0]!.text).toMatch(/You v1 \(latest\): dextra_erpvp_164 \(Heavy Knight, RL 164, fingerprint [0-9a-f]{8}\) — uploaded\nOpponent v1 \(latest\): dextra_138 \(Heavy Knight, RL 138, fingerprint [0-9a-f]{8}\) — uploaded/);
    c.advance(14 * MIN);
    const sum = JSON.parse(Text(await client.callTool({ name: "build_summary", arguments: { code } }))[1]!.text);
    expect(sum.loadouts[0].maxHp).toBe(2402); // one-build tool: the code means your build
    c.advance(14 * MIN); // still alive: the summary call 14 min ago was activity
    const hit = await client.callTool({ name: "compute_hit", arguments: { code, attackA: { attack: "1h R1 1" }, ignoreRules: true } });
    expect(hit.isError).toBeFalsy();
    // Same numbers as the builds given directly to a local (stdio) server: A = you, B = opponent.
    const local = await connect(undefined);
    const direct = await local.callTool({ name: "compute_hit", arguments: { buildA: B1, buildB: B2, attackA: { attack: "1h R1 1" }, ignoreRules: true } });
    const { buildsUsed, ...hitJson } = JSON.parse(Text(hit)[1]!.text);
    expect(hitJson).toEqual(JSON.parse(Text(direct)[1]!.text));
    expect(buildsUsed.map((u: { arg: string; role: string; version: number }) => `${u.arg}=${u.role} v${u.version}`)).toEqual(["buildA=you v1", "buildB=opponent v1"]);
    const opp = JSON.parse(Text(await client.callTool({ name: "build_summary", arguments: { build: `${code} opponent` } }))[1]!.text);
    const oppDirect = JSON.parse(Text(await local.callTool({ name: "build_summary", arguments: { build: B2 } }))[1]!.text);
    await local.close();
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

describe("Build versions (zer0, 2026-11-30: edits saved under the code, never handed to the AI)", () => {
  const withVig = (b: Build, vig: number): Build => ({ ...b, stats: { ...b.stats, vig } });
  it("fingerprint: stable, ignores the name, changes with one stat point", () => {
    expect(buildFingerprint(B1)).toMatch(/^[0-9a-f]{8}$/);
    expect(buildFingerprint({ ...B1, name: "renamed" })).toBe(buildFingerprint(B1));
    expect(buildFingerprint(JSON.parse(JSON.stringify(B1)))).toBe(buildFingerprint(B1));
    expect(buildFingerprint(withVig(B1, B1.stats.vig - 1))).not.toBe(buildFingerprint(B1));
  });
  it("saveVersion: next number, becomes the latest, older ones stay; v1 is never dropped past the cap", () => {
    const s = new SessionStore();
    const { code } = s.upload("u1", B1, B2);
    const v2 = s.saveVersion(code, "you", withVig(B1, 50), 1, ["vig 50"]);
    expect(v2).toMatchObject({ version: 2, parent: 1, changes: ["vig 50"] });
    expect(s.build(code, "you").stats.vig).toBe(50);
    expect(s.version(code, "you").version).toBe(2);
    expect(s.version(code, "you", 1).build.stats.vig).toBe(B1.stats.vig);
    expect(s.version(code, "opponent").version).toBe(1);
    expect(s.buildCount).toBe(3);
    for (let i = 0; i < MAX_VERSIONS + 5; i++) s.saveVersion(code, "you", withVig(B1, 30 + (i % 20)), 1, [`vig ${30 + (i % 20)}`]);
    const kept = s.get(code).versions.you;
    expect(kept).toHaveLength(MAX_VERSIONS);
    expect(kept[0]!.version).toBe(1);
    expect(kept[kept.length - 1]!.version).toBe(MAX_VERSIONS + 7); // numbers are never reused
    expect(() => s.version(code, "you", 2)).toThrow(/has no v2\. Kept versions: v1, v9/);
    expect(() => s.version(code, "you", 2)).toThrow(SessionError);
  });
});

describe("MCP tools by code only, with versions", () => {
  const Text = (r: unknown) => (r as { content: { text: string }[] }).content;
  const J = (r: unknown) => JSON.parse(Text(r)[1]!.text);
  const connect = async (opts: Parameters<typeof createServer>[0]) => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createServer(opts).connect(st);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(ct);
    return client;
  };
  // The hosted server runs tools on workers; this dispatch runs the same handlers in-process, so the post-processing is the hosted path.
  const handlers = toolHandlers();
  const dispatch = async (tool: string, args: Record<string, unknown>) => handlers.get(tool)!(args);
  const hp = async (client: Client, build: string) => J(await client.callTool({ name: "build_summary", arguments: { build } })).loadouts[0].maxHp;

  it("full builds are refused on the hosted server, in any argument; the instructions say why", async () => {
    const store = new SessionStore();
    const { code } = store.upload("u1", B1, B2);
    const client = await connect({ sessions: store, dispatch });
    for (const args of [{ build: B1 }, { build: exported164 }, { build: JSON.stringify(B1) }]) {
      const r = await client.callTool({ name: "build_summary", arguments: args });
      expect(r.isError).toBe(true);
      expect(Text(r)[0]!.text).toMatch(/build: this server takes builds only by code/);
    }
    const mixed = await client.callTool({ name: "compute_hit", arguments: { buildA: code, buildB: B2, attackA: { attack: "1h R1 1" } } });
    expect(Text(mixed)[0]!.text).toMatch(/takes builds only by code/);
    expect(client.getInstructions()).toMatch(/never keep, rebuild or paste a full build/);
    expect(client.getInstructions()).toMatch(/call edit_build with the code: it saves a new version/);
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === "compute_hit")!.inputSchema.properties!.buildA).toMatchObject({ description: expect.stringMatching(/Full builds aren't accepted/) });
    await client.close();
  });

  it("edit_build by code saves v2; the bare code then uses it; v1 stays reachable; editing from v1 branches to v3", async () => {
    const store = new SessionStore();
    const { code } = store.upload("u1", B1, B2);
    const client = await connect({ sessions: store, dispatch });
    const before = await hp(client, code);
    const e1 = await client.callTool({ name: "edit_build", arguments: { code, edits: { addStats: { vig: -2, dex: 2 } } } });
    expect(e1.isError).toBeFalsy();
    expect(Text(e1)[0]!.text).toMatch(new RegExp(`Saved as ${code} you v2 \\(edited from v1\\)\\. The bare code now uses v2`));
    expect(Text(e1)[0]!.text).toMatch(new RegExp(`Builds used: build = ${code} you v1 \\([0-9a-f]{8}\\)\\n\\nData: Emilia`));
    expect(J(e1).saved).toMatchObject({ code, role: "you", version: 2, from: 1 });
    expect(await hp(client, code)).toBeLessThan(before);
    expect(await hp(client, `${code} you v1`)).toBe(before);
    expect(await hp(client, `${code} v2`)).toBe(await hp(client, code));
    // Branch from the upload, not from v2: v3's parent is v1 and it only has the str change.
    const e2 = await client.callTool({ name: "edit_build", arguments: { build: `${code} you v1`, edits: { addStats: { str: 1 } } } });
    expect(J(e2).saved).toMatchObject({ version: 3, from: 1 });
    expect(store.version(code, "you").build.stats).toMatchObject({ vig: B1.stats.vig, str: B1.stats.str + 1, dex: B1.stats.dex });
    // The opponent's build versions on its own.
    const e3 = await client.callTool({ name: "edit_build", arguments: { build: `${code} opponent`, edits: { addStats: { vig: 1 } } } });
    expect(J(e3).saved).toMatchObject({ role: "opponent", version: 2, from: 1 });
    const gs = Text(await client.callTool({ name: "get_session", arguments: { code } }))[0]!.text;
    expect(gs).toMatch(/You v1: .* — uploaded\nYou v2: .* — from v1: vig: 97 → 95; dex: 56 → 58\nYou v3 \(latest\): .* — from v1: str: 18 → 19\n/);
    expect(gs).toMatch(/Opponent v2 \(latest\)/);
    // A version that isn't kept is a clear error naming the kept ones.
    const bad = await client.callTool({ name: "build_summary", arguments: { build: `${code} you v9` } });
    expect(Text(bad)[0]!.text).toMatch(/has no v9\. Kept versions: v1, v2, v3/);
    await client.close();
  });

  it("nothing is saved by an edit that changes nothing, by what_if, or by the optimizers", async () => {
    const store = new SessionStore();
    const { code } = store.upload("u1", B1, B2);
    const client = await connect({ sessions: store, dispatch });
    await client.callTool({ name: "edit_build", arguments: { code, edits: {} } });
    await client.callTool({ name: "what_if", arguments: { code, edits: { addStats: { vig: -2, dex: 2 } } } });
    await client.callTool({ name: "optimize_stats", arguments: { code, free: ["vig", "dex"] } });
    expect(store.get(code).versions.you).toHaveLength(1);
    await client.close();
  });

  it("no result carries a full build: only fingerprints (get_session, edit_build, build_summary, what_if, optimizers, fix_legality)", async () => {
    const store = new SessionStore();
    const { code } = store.upload("u1", B1, B2);
    const client = await connect({ sessions: store, dispatch });
    const calls = [
      { name: "get_session", arguments: { code } },
      { name: "edit_build", arguments: { code, edits: { addStats: { vig: -1, dex: 1 } } } },
      { name: "build_summary", arguments: { code } },
      { name: "what_if", arguments: { code, edits: { addStats: { vig: -2, dex: 2 } } } },
      { name: "optimize_stats", arguments: { code, free: ["vig", "dex"] } },
      { name: "fix_legality", arguments: { code } },
    ];
    for (const c of calls) {
      const r = await client.callTool(c);
      expect(r.isError, c.name).toBeFalsy();
      const all = Text(r).map((t) => t.text).join("\n");
      expect(all, c.name).not.toMatch(/"rightHand"/);
    }
    const opt = J(await client.callTool({ name: "optimize_stats", arguments: { code, free: ["vig", "dex"] } }));
    expect(opt.results[0].build).toEqual({ fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
    await client.close();
  });

  it("the fingerprint a result reports is the one get_session lists for that version", async () => {
    const store = new SessionStore();
    const { code } = store.upload("u1", B1, B2);
    const client = await connect({ sessions: store, dispatch });
    const gs = J(await client.callTool({ name: "get_session", arguments: { code } }));
    const r = J(await client.callTool({ name: "compute_hit", arguments: { code, attackA: { attack: "1h R1 1" }, ignoreRules: true } }));
    expect(r.buildsUsed[0].fingerprint).toBe(gs.you[0].fingerprint);
    expect(r.buildsUsed[1].fingerprint).toBe(gs.opponent[0].fingerprint);
    await client.close();
  });
});

describe("list_inventory over MCP (D23)", () => {
  const Text = (r: unknown) => (r as { content: { text: string }[] }).content;
  const connect = async (opts: Parameters<typeof createServer>[0]) => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createServer(opts).connect(st);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(ct);
    return client;
  };
  const ok = (text: string, name: string) => ({ text, sizeBytes: text.length, name });
  it("the upload keeps both inventories (deduplicated) and says so; the tool lists yours or the opponent's by code", async () => {
    resetCooldowns();
    const ctx = { data: loadGameData(), ruleset: loadLadderRuleset(), store: new SessionStore() };
    const up = uploadPairCommand(ctx, "u1", { you: ok(exported164, "a.json"), opponent: ok(exported138, "b.json") });
    expect(up.text).toMatch(/Inventory — you: 30 weapons, 42 talismans, 18 armour pieces \(unique\); opponent: \d+ weapons/);
    const { code } = ctx.store.ofOwner("u1")!;
    const client = await connect({ sessions: ctx.store });
    const mine = await client.callTool({ name: "list_inventory", arguments: { code, kind: "weapons" } });
    expect(mine.isError).toBeFalsy();
    const text = Text(mine)[0]!.text;
    expect(text).toMatch(/Weapons \(30\):\n  Falx ×150 — /);
    expect(text).toMatch(/  Nagakiba ×68 — Katana; str \d+ \/ dex \d+/);
    expect(text).not.toMatch(/Armour:|Talismans/);
    expect(Text(mine).map((t) => t.text).join("").length).toBeLessThan(9000); // vs ~112 KB of grid in the export
    const opp1 = Text(await client.callTool({ name: "list_inventory", arguments: { code, role: "opponent", kind: "talismans" } }))[0]!.text;
    const opp2 = Text(await client.callTool({ name: "list_inventory", arguments: { code: `${code} opponent`, kind: "talismans" } }))[0]!.text;
    expect(opp1).toMatch(new RegExp(`^${code} opponent's inventory`));
    expect(opp2).toBe(opp1);
    await client.close();
  });
  it("a code without inventory says to upload again; the hosted server won't read an export; locally the export works", async () => {
    const store = new SessionStore();
    const { code } = store.upload("u1", B1, B2);
    const hosted = await connect({ sessions: store });
    expect(Text(await hosted.callTool({ name: "list_inventory", arguments: { code } }))[0]!.text).toMatch(/has no inventory for your build.*Upload the planner exports again/);
    expect(Text(await hosted.callTool({ name: "list_inventory", arguments: { plannerExport: exported164 } }))[0]!.text).toMatch(/only from an uploaded code/);
    await hosted.close();
    const local = await connect(undefined);
    const r = await local.callTool({ name: "list_inventory", arguments: { plannerExport: exported164, kind: "armour" } });
    expect(Text(r)[0]!.text).toMatch(/^This build's inventory .*\nArmour:\n  head: /);
    await local.close();
  });
});
