import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer as netServer } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CREDIT_LINE } from "@ertc/engine";
import { createServer } from "../src/server.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const golden = JSON.parse(readFileSync(ROOT + "fixtures/golden/damage.json", "utf8")).builds;
const A = golden["str-shamshir-125"];
const B = golden["dex-shamshir-125"];

type Text = { type: string; text: string };
// callTool's result type is a union (legacy toolResult variant); our server always returns `content`.
const jsonOf = (r: unknown) => JSON.parse(((r as { content: Text[] }).content)[1]!.text);

describe("MCP tools (in-memory)", () => {
  let client: Client;
  beforeAll(async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createServer().connect(st);
    client = new Client({ name: "test", version: "0" });
    await client.connect(ct);
  });
  afterAll(() => client.close());

  it("exposes the tools from docs/06", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "armour_vs_opponent", "best_infusion", "build_summary", "check_legality", "compare_sets", "compute_hit", "compute_trade", "edit_build", "explain_formula", "find_armour",
      "find_item", "fix_legality", "frame_data", "get_session", "list_assumptions", "list_attacks", "list_inventory", "load_planner", "matchup_report", "optimize_stats", "optimize_talismans", "poise_check",
      "rank_weapons", "status_procs", "sweep_rune_level", "trade_timing", "what_if",
    ]);
    for (const t of tools) expect(t.description).toBeTruthy();
  });
  it("compute_trade returns the planner-verified trade with patch, assumptionsUsed and credit", async () => {
    const r = await client.callTool({ name: "compute_trade", arguments: { buildA: A, buildB: B, attackA: { attack: "2h R1 1" }, attackB: { attack: "2h R1 1" } } });
    const j = jsonOf(r);
    expect(j.verdict.kind).toBe("trade");
    expect([j.a.damage.total, j.b.damage.total]).toEqual([286, 243]);
    expect(j.meta).toMatchObject({ patch: "1.17", credit: CREDIT_LINE });
    // The 2H R1 rows now resolve through BehaviorParam_PC, so the 2H flag comes from AtkParam, not A8.
    expect(j.meta.assumptionsUsed).toEqual(expect.any(Array));
    expect(j.meta.assumptionsUsed).not.toContain("A8");
  });
  it("compute_hit accepts builds as JSON strings and returns both directions", async () => {
    const j = jsonOf(await client.callTool({ name: "compute_hit", arguments: { buildA: JSON.stringify(A), buildB: B, attackA: { attack: "1h R1 1" } } }));
    expect([j.aToB.total, j.bToA.total]).toEqual([238, 230]);
  });
  it("engine errors come back as tool errors naming the problem", async () => {
    const r = await client.callTool({ name: "compute_hit", arguments: { buildA: A, buildB: B, attackA: { attack: "nope" } } });
    expect(r.isError).toBe(true);
    expect((r.content as Text[])[0]!.text).toMatch(/can't do "nope"/);
    const illegal = await client.callTool({ name: "compute_hit", arguments: { buildA: A, buildB: B, attackA: { attack: "1h R1 1" }, overridesA: { talismans: ["shard of alexander"] } } });
    expect((illegal.content as Text[])[0]!.text).toMatch(/Shard of Alexander/); // loose name resolved, then the ban applies
    const typo = await client.callTool({ name: "compute_hit", arguments: { buildA: A, buildB: B, attackA: { attack: "1h R1 1" }, overridesA: { buffs: ["sacred blaed"] } } });
    expect((typo.content as Text[])[0]!.text).toMatch(/Did you mean: Sacred Blade/);
  });
  it("list_attacks, sweep, legality, assumptions, explain all answer", async () => {
    expect(jsonOf(await client.callTool({ name: "list_attacks", arguments: { build: A } })).attacks[0].weapon).toBe("Shamshir");
    const sweep = jsonOf(await client.callTool({ name: "sweep_rune_level", arguments: { buildA: A, buildB: B, attackA: { attack: "2h R1 1" }, attackB: { attack: "2h R1 1" }, rlA: "107..109:2" } }));
    expect(sweep.rows.map((r: { aToB: number }) => r.aToB)).toEqual([250, 255]);
    expect(jsonOf(await client.callTool({ name: "check_legality", arguments: { build: A } })).legal).toBe(true);
    expect(jsonOf(await client.callTool({ name: "list_assumptions", arguments: {} })).assumptions).toHaveLength(14);
    expect((await client.callTool({ name: "explain_formula", arguments: { topic: "defence curve" } })).content).toBeTruthy();
  });
});

describe("MCP over Streamable HTTP (pnpm mcp:http)", () => {
  let proc: ChildProcess;
  let port: number;
  beforeAll(async () => {
    port = await new Promise<number>((resolve) => {
      const s = netServer().listen(0, () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    proc = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/http.ts", import.meta.url))], { env: { ...process.env, PORT: String(port), DISCORD_TOKEN: "", DISCORD_INSTALL_URL: "https://discord.com/oauth2/authorize?client_id=123" }, stdio: "pipe" });
    await new Promise<void>((resolve, reject) => {
      proc.stdout!.on("data", (d: Buffer) => d.toString().includes("POST /mcp") && resolve());
      proc.on("exit", (code) => reject(new Error(`server exited ${code}`)));
    });
  }, 30_000);
  afterAll(() => proc?.kill());

  it("GET /health is 200 after the self-test", async () => {
    const r = await fetch(`http://127.0.0.1:${port}/health`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, sessions: { active: 0, max: 500 }, workers: { workers: 2, busy: 0, waiting: 0, maxQueue: 64 }, discordBot: "off" });
  });
  it("POST /mcp serves tools (on a worker)", async () => {
    const client = new Client({ name: "http-test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    const j = jsonOf(await client.callTool({ name: "find_item", arguments: { query: "Shamshir", kind: "weapon" } }));
    expect(j.exact).toMatchObject({ kind: "weapon", name: "Shamshir" });
    await client.close();
  });
  // Hosted = builds by code only (zer0, 2026-11-30). Calculations by code are tested in sessions.test.ts; this server has no Discord.
  it("POST /mcp refuses full builds, even a ≈250 KB planner export, and says to pass the code", async () => {
    const client = new Client({ name: "http-test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    const exported = readFileSync(ROOT + "fixtures/builds/planner-exports/dextra-138.json", "utf8");
    for (const args of [{ name: "build_summary", arguments: { build: exported } }, { name: "compute_trade", arguments: { buildA: A, buildB: B, attackA: { attack: "2h R1 1" }, attackB: { attack: "2h R1 1" } } }]) {
      const r = await client.callTool(args);
      expect(r.isError).toBe(true);
      expect((r.content as Text[])[0]!.text).toMatch(/takes builds only by code.*Pass the code.*edit_build.*\/ertc build upload/);
    }
    await client.close();
  });
  it("a body over 2 MB gets 413 with advice, not a dropped connection", async () => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "x".repeat(3 * 1024 * 1024) });
    expect(r.status).toBe(413);
    expect((await r.json()).error.message).toMatch(/too large/);
  });
  it("anything that isn't a code (here broken JSON) is the same clear refusal", async () => {
    const client = new Client({ name: "http-test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    const r = await client.callTool({ name: "build_summary", arguments: { build: "{not json" } });
    expect(r.isError).toBe(true);
    expect((r.content as Text[])[0]!.text).toMatch(/takes builds only by code/);
    await client.close();
  });
  it("GET /discord forwards to the bot's install link", async () => {
    const r = await fetch(`http://127.0.0.1:${port}/discord`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("https://discord.com/oauth2/authorize?client_id=123");
  });
  it("GET /mcp is rejected (stateless, POST only)", async () => {
    expect((await fetch(`http://127.0.0.1:${port}/mcp`)).status).toBe(405);
  });
});

describe("MCP build tools (in-memory)", () => {
  let client: Client;
  // zer0's duels build as exported from the planner (fixtures/builds/planner-exports), sent as the raw export.
  const exported = readFileSync(ROOT + "fixtures/builds/planner-exports/dextra-erpvp-164.json", "utf8");
  beforeAll(async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createServer().connect(st);
    client = new Client({ name: "test", version: "0" });
    await client.connect(ct);
  });
  afterAll(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) throw new Error((r.content as Text[])[0]!.text);
    const text = (r.content as Text[])[0]!.text;
    expect(text, `${name} output carries the credit line (rule 9)`).toContain(CREDIT_LINE);
    return { text, json: jsonOf(r) };
  };

  it("build_summary takes a planner export and returns planner numbers plus a neutral build to reuse", async () => {
    const { text, json } = await call("build_summary", { build: exported });
    expect(json.loadouts[0]).toMatchObject({ maxHp: 2402, maxStamina: 156, equipLoad: { percent: 62.95, roll: "Medium" } });
    expect(json.build.armour.head).toBe("Imp Head (Lion)");
    expect(text).toContain(CREDIT_LINE);
  });
  it("edit_build → load_planner → find_armour → compare_sets → poise_check, all by loose names", async () => {
    const edited = (await call("edit_build", { build: exported, edits: { addStats: { vig: -39, dex: 39 } } })).json;
    expect(edited.runeLevel).toEqual({ before: 164, after: 164 });
    const b = edited.build;
    const loadouts = [
      { label: "Erdtree", talismans: ["Ritual Sword Talisman", "Ritual Shield Talisman", "crimson amber medallion +3", "erdtrees favor +2"], rightHand: ["rakshasas great katana"], leftHand: ["hand axe"] },
      { label: "Jar", talismans: ["Ritual Sword Talisman", "Ritual Shield Talisman", "Crimson Amber Medallion +3", "Great-Jar's Arsenal"], rightHand: ["Knight's Greatsword"], leftHand: ["Arbalest"] },
    ];
    const load = (await call("load_planner", { build: b, loadouts })).json;
    expect(load.tightest).toEqual({ label: "Erdtree", armourLimit: 51.82 });
    const found = (await call("find_armour", { build: b, loadouts, minPoise: 91, fixed: { head: "imp head lion" }, rankBy: ["immunity"], top: 1 })).json;
    expect(found.results[0].pieces.map((p: { name: string }) => p.name)).toEqual(["Imp Head (Lion)", "Verdigris Armor", "Gravebird Bracelets", "Verdigris Greaves"]);
    const cmp = (await call("compare_sets", { sets: [{ head: "Circlet of Light", body: "Verdigris Armor", arms: "Verdigris Gauntlets", legs: "Verdigris Greaves" }, found.results[0].pieces.reduce((o: Record<string, string>, p: { slot: string; name: string }) => ({ ...o, [p.slot]: p.name }), {})], build: b, loadouts })).json;
    expect(cmp.sets[1].delta.immunity).toBe(-10);
    const poise = (await call("poise_check", { attacker: B, attacks: [{ attack: "1h R1 1" }], defender: b })).json;
    expect(poise.poiseNeeded).toBe(111);
  });
  it("matchup tools answer over MCP with a planner export on one side", async () => {
    const m = (await call("matchup_report", { buildA: exported, buildB: A, attacksA: [{ attack: "1h R1 1" }] })).json;
    expect(m.aToB[0].damage).toBeGreaterThan(0);
    expect((await call("what_if", { buildA: exported, edits: { addStats: { vig: -2, dex: 2 } }, buildB: A })).json.changes).toEqual(["vig: 97 → 95", "dex: 56 → 58"]);
    expect((await call("armour_vs_opponent", { build: exported, sets: [{ label: "as built" }], opponent: A, attacks: [{ attack: "2h R1 1" }] })).json.sets[0].rows[0].damage).toBeGreaterThan(0);
    expect((await call("status_procs", { attacker: exported, attack: { attack: "1h R1 1" }, defender: A, secondsBetweenAttacks: 1 })).json.statuses[0].status).toBe("bleed");
    const f = (await call("frame_data", { build: A, attacks: [{ attack: "2h R1 1" }], opponent: B, opponentAttack: { attack: "2h R1 1" } })).json;
    expect(f.frames[0].startup).toBe(14);
    expect(f.meta.assumptionsUsed).toContain("A14");
    expect((await call("trade_timing", { buildA: A, buildB: B, attackA: { attack: "2h R1 1" }, attackB: { attack: "2h R1 1" }, from: -5, to: 5, scenario: "base" })).json.ranges.length).toBeGreaterThan(0);
  });
  it("optimizers answer over MCP", async () => {
    expect((await call("best_infusion", { build: exported, opponent: A })).json.results.length).toBeGreaterThan(1);
    expect((await call("rank_weapons", { build: exported, opponent: A, category: "katana", attack: "1h R1 1", top: 3 })).json.results).toHaveLength(3);
    expect((await call("optimize_stats", { build: exported, opponent: A, free: ["str", "dex"], top: 2 })).json.results).toHaveLength(2);
    expect((await call("optimize_talismans", { build: exported, opponent: A, top: 2 })).json.results.length).toBeGreaterThan(0);
    // dextra_erpvp_164: RL 164 at 99 vigor (97 + Imp Head (Lion)) is legal on PSN (zer0, 2026-11-28), so nothing to fix.
    const fix = (await call("fix_legality", { build: exported })).json;
    expect(fix.legalNow).toBe(true);
    expect(fix.notes).toEqual(["rune level 164 is legal on PSN only (99 vigor, no Rune Arcs there); on PC the ladder needs 125"]);
    expect(fix.legalAfter).toBe(true);
  });
  it("find_item and errors with suggestions", async () => {
    expect((await call("find_item", { query: "misericorde" })).json.exact.name).toBe("Miséricorde");
    const bad = await client.callTool({ name: "edit_build", arguments: { build: exported, edits: { armour: { legs: "bull goat greves" } } } });
    expect(bad.isError).toBe(true);
    expect((bad.content as Text[])[0]!.text).toMatch(/Did you mean: Bull-Goat Greaves/);
  });
});

describe("MCP over stdio — the exact command docs/setup.md gives to Claude Code", () => {
  it("`pnpm -s --dir <repo> mcp:stdio` speaks clean MCP on stdout", async () => {
    const client = new Client({ name: "stdio-test", version: "0" });
    await client.connect(new StdioClientTransport({ command: "pnpm", args: ["-s", "--dir", ROOT, "mcp:stdio"], stderr: "ignore" }));
    const j = jsonOf(await client.callTool({ name: "compute_hit", arguments: { buildA: A, buildB: B, attackA: { attack: "2h R1 1" } } }));
    expect([j.aToB.total, j.bToA.total]).toEqual([286, 243]);
    await client.close();
  }, 30_000);
});
