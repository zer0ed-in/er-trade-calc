// MCP server (docs/06): thin wrapper over the engine API. Locally (stdio) builds come inline as JSON in tool arguments. On the hosted
// server builds come only by session code (Discord uploads, versions saved by edit_build), and results never carry full builds.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { inventorySummary, loadBuild } from "@ertc/builds";
import { buildFingerprint, CODE_PATTERN, normaliseCode, SessionError, type Role, type SessionStore } from "./sessions.ts";
import { Busy } from "./limiter.ts";
import { findFormulaSection, formulaSections, loadGameData, loadLadderRuleset } from "@ertc/data";
import {
  apiAssumptions, apiAttacks, apiHit, runeLevel, apiLegal, apiSweep, apiTrade, ARMOUR_STATS, buildSummary, compareSets, CREDIT_LINE, editBuild, EngineError,
  findArmour, findItem, ITEM_KINDS, normaliseBuild, resolveName, planLoad, poiseCheck,
  renderAttacks, renderCompareSets, renderFindArmour, renderHit, renderLegal, renderLoadPlan, renderPoiseCheck, renderSummary, renderSweep, renderTrade,
  resultMeta, type AttackChoice, type Build, type CommonOptions, type Context, type SideOverrides,
  armourVsOpponent, frameDataTool, matchupReport, renderArmourVs, renderFrameData, renderMatchup, renderStatusProcs, renderTradeTiming, renderWhatIf,
  statusProcs, tradeTiming, whatIf,
  bestInfusion, fixLegality, optimizeStats, optimizeTalismans, rankWeapons, renderFixLegality, renderOptimize,
  INVENTORY_KINDS, inventoryListing, renderInventory,
} from "@ertc/engine";

const NEVER_INVENT =
  "Quote the engine's numbers exactly; never invent or adjust numbers. Mention the assumptions listed in assumptionsUsed when answering. " +
  // zer0's ChatGPT test 2026-11-28: it web-searched mid-answer. We can't block a client's own tools, only tell it plainly.
  "Use only er-trade-calc for damage, stats, frames, items and rules: don't search the web for them (web numbers are often for other patches or wrong).";

// ---- shared input schemas --------------------------------------------------------------------------
const buildInput = z
  .union([z.string(), z.record(z.string(), z.unknown())])
  .describe("A build. Usually leave this out and pass `code` instead: the code fills your build and your opponent's automatically. To pick one of a code's builds here: \"K7QX-92MD you\" or \"K7QX-92MD opponent\". Also accepted: the JSON exported from Emilia's ER Build Planner (object, JSON string or base64), or a neutral build {class, stats{vig,mnd,end,str,dex,int,fth,arc}, rightHand[{weapon,infusion,upgrade,ashOfWar?}], armour{head,body,arms,legs}, talismans[], buffs[]}.");

/**
 * A session code, as text or {code, role, version}: "NBU6-7VAW", "nbu67vaw", "NBU6-7VAW you", "NBU6-7VAW opponent" (also "me"/"opp",
 * "1"/"2"), and a saved version: "NBU6-7VAW you v2", "NBU6-7VAW v3" (no version = the latest).
 * zer0, 2026-11-28: ChatGPT passed the bare code as the build and got a confusing "not JSON" error. The text form is short by design
 * (code + at most a 20-character role word), so a planner export string can never be mistaken for a code. No role = the role of the
 * argument it's in (build/buildA/attacker = you; buildB/opponent/defender = opponent).
 */
function sessionRef(v: unknown): { code: string; role?: Role; version?: number } | undefined {
  const roleWord = (w: unknown): Role | undefined => {
    const x = String(w ?? "").trim().toLowerCase().replace(/^slot\s*/, "");
    if (["you", "me", "my", "mine", "my build", "your build", "1"].includes(x)) return "you";
    if (["opponent", "opp", "them", "enemy", "opponent's build", "2"].includes(x)) return "opponent";
    return undefined;
  };
  const versionOf = (w: unknown): number | undefined => {
    if (w === undefined || w === null || w === "") return undefined;
    const n = Number(String(w).trim().replace(/^v(?:ersion)?\s*/i, ""));
    if (!Number.isInteger(n) || n < 1) throw new EngineError(`"${String(w)}" isn't a version: use a number like 2 or "v2".`, "invalid-option");
    return n;
  };
  if (v && typeof v === "object" && "code" in v && !("stats" in v)) {
    const x = v as { code: unknown; role?: unknown; slot?: unknown; version?: unknown };
    const role = roleWord(x.role ?? x.slot);
    const version = versionOf(x.version);
    return { code: String(x.code), ...(role && { role }), ...(version && { version }) };
  }
  if (typeof v !== "string") return undefined;
  const m = /^\s*([a-z0-9]{4})-?([a-z0-9]{4})(?:\s*[:/#,]\s*|\s+)?([\w .'-]{0,20}?)\s*$/i.exec(v);
  const code = m && `${m[1]}-${m[2]}`.toUpperCase();
  if (!m || !code || !CODE_PATTERN.test(code)) return undefined;
  if (!m[3]) return { code };
  // A trailing "v2" / "version 2" picks a saved version; what's left (if anything) is the role.
  const vm = /^(.*?)\s*\bv(?:ersion)?\s*(\d+)$/i.exec(m[3]);
  const version = vm ? versionOf(vm[2]) : undefined;
  const word = vm ? vm[1]! : m[3];
  if (!word) return { code, ...(version && { version }) };
  const role = roleWord(word);
  if (!role) throw new EngineError(`"${word}" isn't one of the code's builds: use "${code} you" or "${code} opponent" (add " v2" for a saved version).`, "invalid-option");
  return { code, role, ...(version && { version }) };
}

const attackInput = z.object({
  attack: z.string().describe("Planner attack name, e.g. \"2h R1 1\", \"1h R2 1 Release\", \"Storm Blade - Wind Slash 1\". Use list_attacks to get valid names."),
  hits: z.string().optional().describe("Which hits landed: all (default) | first | 1,2 | weapon | flat (aliases blade, wind, projectile)."),
  hand: z.enum(["right", "left"]).optional(),
  slot: z.number().int().min(1).max(3).optional().describe("Weapon slot 1–3 in that hand (default 1). For a \"Paired\" (power-stance) attack leave hand and slot out: the calculator finds the pair in any slots and names it in the result. A weapon that pairs itself when two-handed (Pata, Backhand Blade) uses its \"2h\" attacks."),
  grip: z.enum(["1h", "2h"]).optional().describe("Grip while using a skill (ashes never get the 2H damage bonus)."),
});

const sideInput = z
  .object({
    buffs: z.array(z.string()).optional().describe("Weapon buffs/greases, e.g. \"Sacred Blade\", \"Drawstring Dragonbolt Grease\"."),
    talismans: z.array(z.string()).optional(),
    tears: z.array(z.string()).optional(),
    hpPct: z.number().min(1).max(100).optional().describe("Current HP %."),
  })
  .optional();

const commonShape = {
  scenario: z.enum(["base", "duel-start", "low-hp"]).optional().describe("base = armour only (default); duel-start = full HP with talismans + tears; low-hp = 50% HP, full-HP effects off."),
  overridesA: sideInput,
  overridesB: sideInput,
  ignoreRules: z.boolean().optional().describe("Calculate even if not ladder-legal (results are flagged)."),
};

type AttackIn = z.infer<typeof attackInput>;
const toChoice = (a: AttackIn): AttackChoice => ({
  attack: a.attack,
  ...(a.hits !== undefined && { hits: a.hits }),
  ...(a.hand !== undefined && { hand: a.hand }),
  ...(a.slot !== undefined && { slot: a.slot - 1 }),
  ...(a.grip !== undefined && { grip: a.grip }),
});
// Overrides name talismans/buffs/tears too: match them loosely like build names (exact game name, or an error with suggestions).
const looseOverrides = (data: Context["data"], o: SideOverrides): SideOverrides => ({
  ...o,
  ...(o.talismans && { talismans: o.talismans.map((t) => resolveName(data, "talisman", t).name) }),
  ...(o.buffs && { buffs: o.buffs.map((b) => resolveName(data, "buff", b).name) }),
  ...(o.tears && { tears: o.tears.map((t) => resolveName(data, "tear", t).name) }),
});
const toCommon = (x: { scenario?: CommonOptions["scenario"]; overridesA?: SideOverrides; overridesB?: SideOverrides; ignoreRules?: boolean }, data?: Context["data"]): CommonOptions => ({
  ...(x.scenario && { scenario: x.scenario }),
  ...(x.overridesA && { a: data ? looseOverrides(data, x.overridesA) : x.overridesA }),
  ...(x.overridesB && { b: data ? looseOverrides(data, x.overridesB) : x.overridesB }),
  ...(x.ignoreRules !== undefined && { ignoreRules: x.ignoreRules }),
});

// ---- result helpers ------------------------------------------------------------------------------
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function respond(summary: string, json: unknown): ToolResult {
  return { content: [{ type: "text", text: summary }, { type: "text", text: JSON.stringify(json) }] };
}

/** Engine errors are user-facing (bad attack name, illegal setup…) → tool error, not a crash. Bugs still throw. */
function guard(fn: () => ToolResult): ToolResult {
  try {
    return fn();
  } catch (e) {
    if (e instanceof EngineError) return { content: [{ type: "text", text: `Error (${e.code}): ${e.message}` }], isError: true };
    if (e instanceof SessionError) return { content: [{ type: "text", text: `Error (session ${e.code}): ${e.message}` }], isError: true };
    throw e;
  }
}

/** A stored build a tool call used, by the argument it filled (shown with every hosted result). */
interface UsedBuild { arg: string; code: string; role: Role; version: number; fingerprint: string }

const isBuild = (v: unknown): v is Build => !!v && typeof v === "object" && "stats" in v && "rightHand" in v && "class" in v;
/** Every full build anywhere in a result becomes {fingerprint}: same id the code's versions show, a few bytes instead of ~2 KB each. */
const stripBuilds = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(stripBuilds)
  : isBuild(v) ? { fingerprint: buildFingerprint(v) }
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stripBuilds(x)]))
  : v;

export type ToolResultT = ToolResult;
export type ToolHandler = (args: Record<string, unknown>) => ToolResult;
/** Tools that stay on the main thread (they need the session store or are trivial). */
const MAIN_THREAD_TOOLS = new Set(["get_session", "list_inventory", "list_assumptions", "explain_formula"]);
/** Argument keys that hold a build, and the role a session code fills them with (zer0, 2026-11-28: always you vs opponent). */
const BUILD_ROLES: Record<string, Role> = { build: "you", buildA: "you", attacker: "you", buildB: "opponent", opponent: "opponent", defender: "opponent" };

export interface ServerOptions {
  /** The hosted server's build store (Discord uploads). Without it (stdio), session codes aren't available. */
  sessions?: SessionStore;
  /** Where a player without a code installs the Discord bot (the server's /discord link); shown when a tool gets no builds. */
  uploadHelpUrl?: string;
  /** Run tools elsewhere (the worker pool): gets the validated arguments with session codes already replaced by builds. */
  dispatch?: (tool: string, args: Record<string, unknown>) => Promise<ToolResult>;
}

/** The MCP server; with `dispatch`, tool work goes to the worker pool. */
export function createServer(opts: ServerOptions = {}): McpServer {
  return buildTools(opts).server;
}

/** Every tool's handler by name, for a worker thread to run (no MCP protocol, no session store). */
export function toolHandlers(): Map<string, ToolHandler> {
  return buildTools({}).handlers;
}

function buildTools(opts: ServerOptions): { server: McpServer; handlers: Map<string, ToolHandler> } {
  const ctx: Context = { data: loadGameData(), ruleset: loadLadderRuleset() };
  const build = (input: unknown, label: string): Build => {
    // Session codes are swapped for builds before a tool runs (prepare, below); one here means there's no session store (stdio).
    if (sessionRef(input)) throw new EngineError("Session codes only work on the hosted server; pass the build itself here.", "invalid-option");
    const { build: loaded, warnings } = loadBuild(input, (n) => ctx.data.weaponMeta.get(n)?.somber ?? false);
    // Loose names ("Misericorde", "imp head lion") are matched to the game's exact names; anything unclear is an error with suggestions.
    const b = normaliseBuild(ctx.data, loaded).build;
    if (warnings.length) b.name = `${b.name ?? label} (warnings: ${warnings.join("; ")})`;
    return { ...b, name: b.name ?? label };
  };
  const noBuilds = (missing: string[]) => new EngineError(
    `This needs ${missing.length === 1 ? `a build (${missing[0]})` : `two builds (${missing.join(", ")})`}. Pass \`code\`: the code from the er-trade-calc Discord bot, which fills your build and your opponent's. ` +
    (opts.uploadHelpUrl
      ? `No code yet? Add ER Trade Calc to Discord (${opts.uploadHelpUrl}), run /ertc build upload with your planner export and your opponent's, then give your AI the code. `
      : "") +
    (opts.sessions ? "" : "A build can also be passed directly (planner export JSON or a neutral build, e.g. from edit_build)."), "invalid-option");

  // How a player gets a code, in the instructions the AI reads before calling anything (zer0's test 7.1: ChatGPT asked for a code
  // without saying how to get one, because no tool had been called yet).
  const howToGetCode = `To get a code: add the ER Trade Calc app in Discord${opts.uploadHelpUrl ? ` (${opts.uploadHelpUrl})` : ""}, run /ertc build upload, upload your planner export and your opponent's (Emilia's ER Build Planner → Export and save), then give the code to your AI.`;
  // zer0, 2026-11-30: ChatGPT read the builds once, then rebuilt them from earlier results and pasted them into every call. The code
  // expired unnoticed, tokens went up, and a rebuilt build can silently differ from the upload. Hosted: code only, edits saved as versions.
  const codeOnly = opts.sessions
    ? "Always pass the code; never keep, rebuild or paste a full build (the server refuses them). To change a build, call edit_build with the code: it saves a new version (e.g. K7QX-92MD you v2) and the bare code then means the latest version. Name a version to start from or compare an older one (\"K7QX-92MD you v1\"); get_session lists them. Every result ends with the builds it used (code, version, fingerprint). If a code has expired, ask the user to upload again. "
    : "";
  const server = new McpServer({ name: "er-trade-calc", version: "1.0.0" }, { instructions: `Elden Ring PvP trade calculator (ERPvP ladder, PC, patch ${ctx.data.patch}). ${NEVER_INVENT} Builds come from the er-trade-calc Discord bot: the user uploads their build and their opponent's and gets a code like K7QX-92MD. Pass it as \`code\` to any tool: it fills the user's build and the opponent's (call get_session to see them). For a tool about one build, the code gives the user's build; for the opponent's use build: "K7QX-92MD opponent". ${codeOnly}If the user has no code yet, tell them exactly this: ${howToGetCode} ${CREDIT_LINE}` });
  const handlers = new Map<string, ToolHandler>();
  /**
   * Before a tool runs (on the main thread, where the session store lives): `code` fills every build argument the caller left out with
   * its role (you / opponent); codes given as a build argument are swapped for the stored build; missing required builds are an error
   * that tells the AI how to get a code.
   */
  const prepare = (args: Record<string, unknown>, buildKeys: string[], required: string[]): { args: Record<string, unknown>; used: UsedBuild[] } => {
    if (!buildKeys.length) return { args, used: [] };
    const { code, ...out } = args;
    const used: UsedBuild[] = [];
    for (const k of buildKeys) if (out[k] === undefined && typeof code === "string" && code.trim()) out[k] = { code, role: BUILD_ROLES[k] };
    for (const k of buildKeys) {
      const ref = sessionRef(out[k]);
      if (!ref) {
        if (opts.sessions && out[k] !== undefined) throw new EngineError(
          `${k}: this server takes builds only by code ("K7QX-92MD", "K7QX-92MD opponent", "K7QX-92MD you v2"), not as a full build. ` +
          "Pass the code; to change a build, call edit_build with the code (it saves a new version). " + howToGetCode, "invalid-option");
        continue;
      }
      if (!opts.sessions) throw new EngineError("Session codes only work on the hosted server; pass the build itself here.", "invalid-option");
      const role = ref.role ?? BUILD_ROLES[k]!;
      const v = opts.sessions.version(ref.code, role, ref.version);
      used.push({ arg: k, code: normaliseCode(ref.code), role, version: v.version, fingerprint: v.fingerprint });
      out[k] = { ...structuredClone(v.build), name: v.build.name ?? (role === "you" ? "your build" : "opponent's build") };
    }
    const missing = required.filter((k) => out[k] === undefined);
    if (missing.length) throw noBuilds(missing);
    return { args: out, used };
  };

  /**
   * Hosted only, after a tool ran: edit_build's result is saved as the next version; every full build in the result JSON becomes its
   * fingerprint (the AI refers to builds by code, so sending them back is wasted tokens and invites rebuilding them); and the text and
   * JSON say which builds were used. Stdio results are left as they are.
   */
  const finish = (name: string, result: ToolResult, used: UsedBuild[]): ToolResult => {
    if (!opts.sessions || result.isError) return result;
    const [summary, data, ...rest] = result.content;
    if (!summary) return result;
    let json: Record<string, unknown> | undefined;
    try { json = data ? JSON.parse(data.text) : undefined; } catch { json = undefined; } // a plain-text second part stays as it is
    const lines: string[] = [];
    let saved: (UsedBuild & { from: number }) | undefined;
    if (name === "edit_build" && json && isBuild(json.build) && Array.isArray(json.changes) && json.changes.length) {
      const from = used.find((u) => u.arg === "build")!;
      const v = opts.sessions.saveVersion(from.code, from.role, json.build, from.version, json.changes as string[]);
      saved = { ...from, version: v.version, fingerprint: v.fingerprint, from: from.version };
      lines.push(`Saved as ${from.code} ${from.role} v${v.version} (edited from v${from.version}). The bare code now uses v${v.version}; older versions stay available as "${from.code} ${from.role} v<n>".`);
    }
    if (used.length) lines.push(`Builds used: ${used.map((u) => `${u.arg} = ${u.code} ${u.role} v${u.version} (${u.fingerprint})`).join(" · ")}`);
    if (!lines.length && !json) return result;
    const block = lines.join("\n");
    const at = summary.text.lastIndexOf(CREDIT_LINE);
    const text = !block ? summary.text : at >= 0 ? `${summary.text.slice(0, at)}${block}\n\n${summary.text.slice(at)}` : `${summary.text}\n${block}`;
    const content: ToolResult["content"] = [{ type: "text", text }];
    if (data) content.push(json ? { type: "text", text: JSON.stringify({ ...(stripBuilds(json) as object), ...(used.length && { buildsUsed: used }), ...(saved && { saved }) }) } : data);
    return { ...result, content: [...content, ...rest] };
  };
  // Registers a tool: runs it here, or (hosted, with dispatch) on a worker after `prepare` swapped session codes for builds.
  // Tools that take builds also get an optional `code`, and their build arguments become optional (a code can fill them).
  const register = <S extends z.ZodRawShape>(name: string, def: { title: string; description: string; inputSchema: S }, fn: (args: z.infer<z.ZodObject<S>>) => ToolResult) => {
    handlers.set(name, fn as ToolHandler);
    const shape = def.inputSchema as unknown as Record<string, z.ZodType>;
    const buildKeys = Object.keys(shape).filter((k) => k in BUILD_ROLES);
    const required = buildKeys.filter((k) => !shape[k]!.safeParse(undefined).success);
    const inputSchema: Record<string, z.ZodType> = { ...shape };
    if (buildKeys.length) {
      for (const k of buildKeys) inputSchema[k] = opts.sessions
        ? shape[k]!.optional().describe(`A build by code. Usually leave this out and pass \`code\`. To pick one here: "K7QX-92MD you", "K7QX-92MD opponent", or a saved version "K7QX-92MD you v2" (no version = the latest). Full builds aren't accepted on this server.`)
        : shape[k]!.optional();
      inputSchema.code = z.string().optional().describe(`The code from the er-trade-calc Discord bot (e.g. "K7QX-92MD"). It fills the builds left out here: your build (build / buildA / attacker) and your opponent's (opponent / buildB / defender). No code yet? ${howToGetCode}`);
    }
    const dispatch = opts.dispatch;
    const handler = async (args: Record<string, unknown>) => {
      let prepared: { args: Record<string, unknown>; used: UsedBuild[] };
      try { prepared = prepare(args, buildKeys, required); } catch (e) { return guard(() => { throw e; }); }
      if (!dispatch || MAIN_THREAD_TOOLS.has(name)) return guard(() => finish(name, fn(prepared.args as never), prepared.used));
      let result: ToolResult;
      try {
        result = await dispatch(name, prepared.args);
      } catch (e) {
        // Queue full / waited too long: a clear, retryable tool error. Anything else (worker crash, timeout): log it all, say little.
        if (e instanceof Busy) return { content: [{ type: "text" as const, text: `Error (busy): ${e.message}` }], isError: true };
        console.error(`${name} failed on a worker:`, e);
        return { content: [{ type: "text" as const, text: `Error (internal): the calculation failed (${(e as Error).message}). Try again; if it keeps failing, the inputs may be too large.` }], isError: true };
      }
      // Saving an edit can still fail here (the session expired during the calculation): a session error, not a crash.
      return guard(() => finish(name, result, prepared.used));
    };
    server.registerTool(name, { ...def, inputSchema }, handler as never);
  };

  register(
    "list_attacks",
    { title: "List attacks", description: `Attacks a build can perform, by hand and weapon slot, using the planner's attack names. Power-stance (\"Paired\") attacks are listed on a left slot only when it pairs with a right-hand weapon of the same category, with the pair named. Call this before compute_hit/compute_trade to get valid attack names. ${NEVER_INVENT}`, inputSchema: { build: buildInput } },
    (args) => guard(() => {
      const r = apiAttacks(ctx, build(args.build, "build"));
      return respond(renderAttacks(r), r);
    }),
  );

  register(
    "compute_hit",
    {
      title: "Compute one attack both ways",
      description: `Damage of one attack from build A into build B, and the same attack (or attackB) from B into A, with per-hit numbers. Set breakdown for the full step-by-step. ${NEVER_INVENT}`,
      inputSchema: { buildA: buildInput, buildB: buildInput, attackA: attackInput, attackB: attackInput.optional(), breakdown: z.boolean().optional(), ...commonShape },
    },
    (args) => guard(() => {
      const r = apiHit(ctx, build(args.buildA, "A"), build(args.buildB, "B"), { ...toCommon(args, ctx.data), choiceA: toChoice(args.attackA), ...(args.attackB && { choiceB: toChoice(args.attackB) }) });
      return respond(renderHit(r, !!args.breakdown), r);
    }),
  );

  register(
    "compute_trade",
    {
      title: "Compute a trade",
      description: `Two builds, one attack each: verdict (trade / no trade: X wins / unknown: reason), damage both ways, poise outcome, frames, hits to kill, breakdown. Timing: offset = B starts N frames after A; input delays are additive frames (default 0). ${NEVER_INVENT}`,
      inputSchema: {
        buildA: buildInput, buildB: buildInput, attackA: attackInput, attackB: attackInput,
        offset: z.number().int().optional(), inputDelayA: z.number().int().min(0).optional(), inputDelayB: z.number().int().min(0).optional(),
        poiseTakenA: z.number().min(0).optional(), poiseTakenB: z.number().min(0).optional(),
        breakdown: z.boolean().optional(), ...commonShape,
      },
    },
    (args) => guard(() => {
      const r = apiTrade(ctx, build(args.buildA, "A"), build(args.buildB, "B"), {
        ...toCommon(args, ctx.data), choiceA: toChoice(args.attackA), choiceB: toChoice(args.attackB),
        ...(args.offset !== undefined && { offset: args.offset }),
        ...(args.inputDelayA !== undefined && { inputDelayA: args.inputDelayA }),
        ...(args.inputDelayB !== undefined && { inputDelayB: args.inputDelayB }),
        ...(args.poiseTakenA !== undefined && { poiseTakenA: args.poiseTakenA }),
        ...(args.poiseTakenB !== undefined && { poiseTakenB: args.poiseTakenB }),
      });
      return respond(renderTrade(r, !!args.breakdown), r);
    }),
  );

  const statEnum = z.enum(["vig", "mnd", "end", "str", "dex", "int", "fth", "arc"]);
  register(
    "sweep_rune_level",
    {
      title: "Rune-level sweep",
      description: `Trade table across rune levels for one or both builds. RL changes add/remove points in each build's main damage stat by default (statA/statB to change). Ranges like "95..125" or "95..125:2". The RL-125 rule is not enforced here; other ladder rules are. ${NEVER_INVENT}`,
      inputSchema: { buildA: buildInput, buildB: buildInput, attackA: attackInput, attackB: attackInput, rlA: z.string().optional(), rlB: z.string().optional(), statA: statEnum.optional(), statB: statEnum.optional(), ...commonShape },
    },
    (args) => guard(() => {
      const r = apiSweep(ctx, build(args.buildA, "A"), build(args.buildB, "B"), {
        ...toCommon(args, ctx.data), choiceA: toChoice(args.attackA), choiceB: toChoice(args.attackB),
        ...(args.rlA && { rlA: args.rlA }), ...(args.rlB && { rlB: args.rlB }), ...(args.statA && { statA: args.statA }), ...(args.statB && { statB: args.statB }),
      });
      return respond(renderSweep(r), r);
    }),
  );

  register(
    "check_legality",
    { title: "Ladder legality", description: "Check a build against the ERPvP ladder ruleset (bans, buff restrictions, RL 125, light load). Lists rules the calculator can't check.", inputSchema: { build: buildInput, scenario: commonShape.scenario } },
    (args) => guard(() => {
      const r = apiLegal(ctx, build(args.build, "build"), args.scenario ?? "duel-start");
      return respond(renderLegal(r), r);
    }),
  );

  register(
    "explain_formula",
    {
      title: "Explain a formula",
      description: "Returns the relevant section of the public formulas guide (docs/public/formulas.md), e.g. topic \"defence curve\", \"two-handing\", \"counter hits\". Empty topic lists the sections.",
      inputSchema: { topic: z.string().optional() },
    },
    (args) => guard(() => {
      if (!args.topic?.trim()) return respond(formulaSections().map((s) => s.title).join("\n"), { sections: formulaSections().map((s) => s.title), credit: CREDIT_LINE });
      const s = findFormulaSection(args.topic);
      return respond(s ? `${s.body}\n\n${CREDIT_LINE}` : `No section matches "${args.topic}".`, { section: s, credit: CREDIT_LINE });
    }),
  );

  register(
    "list_assumptions",
    { title: "List assumptions", description: "Every assumption (A1–A15) with status (assumed/confirmed), so answers can be caveated. Results name the unconfirmed ones they used in assumptionsUsed.", inputSchema: {} },
    () => guard(() => {
      const list = apiAssumptions();
      return respond(list.map((a) => `${a.id} [${a.status}] ${a.question} — ${a.reason}`).join("\n"), { assumptions: list, patch: ctx.data.patch, assumptionsUsed: [], credit: CREDIT_LINE });
    }),
  );

  register(
    "get_session",
    {
      title: "Builds from a session code",
      description: "The two builds behind a code from the er-trade-calc Discord bot (/ertc build upload), e.g. \"K7QX-92MD\": the user's build (you) and their opponent's, with every saved version (v1 = the upload; edit_build adds more) and what changed in each. A summary, not the full builds: any other tool takes the same code as `code` and fills both builds itself. Codes expire after a period without use.",
      inputSchema: { code: z.string().describe("e.g. K7QX-92MD") },
    },
    (args) => guard(() => {
      if (!opts.sessions) throw new EngineError("Session codes only work on the hosted server.", "invalid-option");
      const s = opts.sessions.get(args.code);
      const expires = new Date(opts.sessions.expiresAt(s)).toISOString();
      // No full builds here (zer0, 2026-11-30): they were what the AI copied and pasted back. Name, class, RL and the change log are
      // enough to talk about a build; the numbers come from the tools.
      const versions = (role: Role) => s.versions[role].map((v, i, all) => ({
        version: v.version, fingerprint: v.fingerprint, name: v.build.name ?? null, class: v.build.class, runeLevel: runeLevel(ctx.data, v.build),
        ...(v.parent !== undefined && { editedFrom: v.parent }), changes: v.changes, createdAt: new Date(v.createdAt).toISOString(), latest: i === all.length - 1,
      }));
      const lines = (who: string, role: Role) => versions(role).map((v) =>
        `${who} v${v.version}${v.latest ? " (latest)" : ""}: ${v.name ?? "build"} (${v.class}, RL ${v.runeLevel}, fingerprint ${v.fingerprint})` +
        (v.editedFrom !== undefined ? ` — from v${v.editedFrom}: ${v.changes.join("; ")}` : " — uploaded"));
      const text = [
        `Code ${s.code}.`,
        ...lines("You", "you"),
        ...lines("Opponent", "opponent"),
        `Pass code "${s.code}" to any tool; it fills both builds with their latest versions. For a one-build tool it means your build; for the opponent's use build: "${s.code} opponent". For an older version: "${s.code} you v1".`,
        `Expires ${expires} unless used again.`,
        "", CREDIT_LINE,
      ].join("\n");
      return respond(text, { code: s.code, you: versions("you"), opponent: versions("opponent"), expiresAt: expires, meta: resultMeta(ctx.data.patch, []) });
    }),
  );

  register(
    "list_inventory",
    {
      title: "What a player owns",
      description: "Unique weapons (with category, stat requirements, somber), armour per slot and talismans in a player's inventory, each once with a count (×n copies). For questions like \"what could replace my Nagakiba with lower strength?\": pick candidates here, then rank them with rank_weapons (weapons: their names). Works for your build and the opponent's. Not for swap layouts or inventory grids.",
      inputSchema: {
        code: z.string().optional().describe("The code from the er-trade-calc Discord bot, e.g. \"K7QX-92MD\" (or \"K7QX-92MD opponent\")."),
        role: z.enum(["you", "opponent"]).optional().describe("Whose inventory (default you)."),
        kind: z.enum(INVENTORY_KINDS).optional().describe("weapons | armour | talismans | all (default all)."),
        plannerExport: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe("Local server only: the planner export itself (the hosted server uses the code)."),
      },
    },
    (args) => guard(() => {
      let inv;
      let who: string;
      if (opts.sessions) {
        if (args.plannerExport !== undefined) throw new EngineError("This server reads inventories only from an uploaded code: pass `code`. " + howToGetCode, "invalid-option");
        const ref = args.code ? sessionRef(args.code) : undefined;
        if (!ref) throw new EngineError(`Pass \`code\` (e.g. "K7QX-92MD"). ${howToGetCode}`, "invalid-option");
        const role: Role = args.role ?? ref.role ?? "you";
        const s = opts.sessions.get(ref.code);
        inv = s.inventory[role];
        if (!inv) throw new EngineError(`${s.code} has no inventory for ${role === "you" ? "your build" : "the opponent's build"}: it was uploaded before inventories were kept, or from a file that isn't a planner export. Upload the planner exports again with /ertc build upload.`, "invalid-option");
        who = `${s.code} ${role === "you" ? "your" : "opponent's"}`;
      } else {
        if (args.code) throw new EngineError("Session codes only work on the hosted server; pass plannerExport here.", "invalid-option");
        if (args.plannerExport === undefined) throw new EngineError("Pass plannerExport: the planner's \"Export and save\" file.", "invalid-option");
        inv = inventorySummary(args.plannerExport);
        who = "This build's";
      }
      const r = inventoryListing(ctx.data, inv, args.kind ?? "all");
      return respond(renderInventory(r, who), r);
    }),
  );

  // ---- build tools (find_item, edit_build, build_summary, load_planner, find_armour, compare_sets, poise_check) ----------------
  const weaponIn = z.union([z.string(), z.object({ weapon: z.string(), infusion: z.string().optional(), ashOfWar: z.string().optional() }), z.null()]);
  const loadoutIn = z.object({
    label: z.string().optional().describe("e.g. \"duel start\", \"Great-Jar\"."),
    talismans: z.array(z.string()).max(4).optional().describe("Replaces the build's talismans in this loadout."),
    rightHand: z.array(weaponIn).max(3).optional().describe("Replaces the right-hand weapons (a plain name = that weapon, Standard infusion)."),
    leftHand: z.array(weaponIn).max(3).optional(),
  });
  const loadoutsIn = z.array(loadoutIn).max(10).optional().describe(
    "Talisman/weapon setups the build moves through, e.g. [{label:\"duel start\", talismans:[…,\"Erdtree's Favor +2\"], rightHand:[\"Rakshasa's Great Katana\"], leftHand:[\"Hand Axe\"]}, {label:\"Great-Jar\", talismans:[…,\"Great-Jar's Arsenal\"], …}]. Armour stays on through every loadout, so it must fit the tightest. Omit to use the build as it is.",
  );
  const rollIn = z.enum(["Light", "Medium", "Heavy"]).optional().describe("Roll every loadout must stay in (default Medium: under 70%).");
  const statIn = z.enum(ARMOUR_STATS as unknown as [string, ...string[]]);
  const REUSE = opts.sessions
    ? "Results give builds as fingerprints, not full builds: refer to builds by code."
    : "The result's `build` is the neutral form: pass it to later calls instead of the planner export (much smaller).";
  const SAVES_VERSION = opts.sessions
    ? " With a code, the edited build is saved as the next version of that build (\"K7QX-92MD you v2\") and the bare code then uses it. Start from an older version by naming it as build, e.g. \"K7QX-92MD you v1\"."
    : "";
  const KEEP_WITH_EDIT = opts.sessions ? " Saves nothing: to keep a change, call edit_build with the same edits." : "";
  const ladderNote = "Load and HP numbers count talismans (duel start).";

  register(
    "find_item",
    {
      title: "Find an item",
      description: "Look up exact game names and item stats: weapons (weight, requirements, somber), armour (weight, poise, negation, resistances, effects), talismans, tears, buffs, ashes, infusions, classes. Part of a name lists matches (\"solitude\" → every Solitude piece); a misspelling gets suggestions. Other tools accept loose names too, but use this when unsure.",
      inputSchema: {
        query: z.string().describe("A name or part of one."),
        kind: z.enum(ITEM_KINDS as unknown as [string, ...string[]]).optional(),
        slot: z.enum(["head", "body", "arms", "legs"]).optional().describe("Armour slot filter."),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    (args) => guard(() => {
      const r = findItem(ctx.data, args.query, { ...(args.kind && { kind: args.kind as never }), ...(args.slot && { slot: args.slot }), ...(args.limit && { limit: args.limit }) });
      const text = [
        r.exact ? `Exact: ${r.exact.kind} "${r.exact.name}" ${JSON.stringify(r.exact.details)}` : `No exact match for "${r.query}".`,
        ...(r.matches.length ? ["Matches:", ...r.matches.map((m) => `  ${m.kind}: ${m.name}`)] : ["No similar names."]),
        "", CREDIT_LINE,
      ].join("\n");
      return respond(text, { ...r, meta: resultMeta(ctx.data.patch, []) });
    }),
  );

  register(
    "edit_build",
    {
      title: "Edit a build",
      description: `Change a build in plain terms: setStats/addStats (e.g. addStats {vig:-2, dex:2}), armour by slot, weapons by hand+slot (weapon/infusion/ash), talismans (replace all or swap one for another), tears, buffs, class. Returns the new build, what changed, rune level before/after, and warnings (requirements not met, ladder rules).${SAVES_VERSION} ${REUSE}`,
      inputSchema: {
        build: buildInput,
        edits: z.object({
          name: z.string().optional(),
          class: z.string().optional(),
          setStats: z.partialRecord(statEnum, z.number().int()).optional(),
          addStats: z.partialRecord(statEnum, z.number().int()).optional(),
          armour: z.object({ head: z.string().nullable().optional(), body: z.string().nullable().optional(), arms: z.string().nullable().optional(), legs: z.string().nullable().optional() }).optional(),
          weapons: z.array(z.object({ hand: z.enum(["right", "left"]), slot: z.number().int().min(1).max(3), weapon: z.string().nullable().optional(), infusion: z.string().optional(), ashOfWar: z.string().nullable().optional() })).optional(),
          talismans: z.array(z.string()).max(4).optional(),
          swapTalismans: z.array(z.object({ from: z.string(), to: z.string().nullable() })).optional(),
          tears: z.array(z.string()).optional(),
          buffs: z.array(z.string()).optional(),
        }),
      },
    },
    (args) => guard(() => {
      const r = editBuild(ctx.data, ctx.ruleset, build(args.build, "build"), args.edits as never);
      const text = [
        ...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []),
        r.changes.length ? `Changed: ${r.changes.join("; ")}` : "Nothing changed.",
        `Rune level ${r.runeLevel.before} → ${r.runeLevel.after}.`,
        ...r.warnings.map((w) => `Warning: ${w}`),
        "", CREDIT_LINE,
      ].join("\n");
      return respond(text, { ...r, meta: resultMeta(ctx.data.patch, []) });
    }),
  );

  register(
    "build_summary",
    {
      title: "Build summary",
      description: `What the planner's Overview shows, per loadout: rune level, HP, FP, stamina, equip load % and roll (with the armour weight limit for medium roll), poise, defence, armour negation %, resistances, attack rating per weapon slot (1H and 2H), unmet requirements and ladder legality. ${ladderNote} ${REUSE}`,
      inputSchema: { build: buildInput, loadouts: loadoutsIn },
    },
    (args) => guard(() => {
      const r = buildSummary(ctx.data, ctx.ruleset, build(args.build, "build"), args.loadouts as never);
      return respond(renderSummary(r), r);
    }),
  );

  register(
    "load_planner",
    {
      title: "Equip load planner",
      description: "Equip load across loadouts: per loadout the %, roll, the armour weight limit and the weapon weight limit for the target roll; which loadout is tightest; and the lowest endurance that keeps every loadout in the roll (points freed or needed). Use for \"what's the heaviest weapon I can use\", \"how much armour fits\", \"can I drop endurance\".",
      inputSchema: { build: buildInput, loadouts: loadoutsIn, roll: rollIn },
    },
    (args) => guard(() => {
      const r = planLoad(ctx.data, build(args.build, "build"), { ...(args.loadouts && { loadouts: args.loadouts as never }), ...(args.roll && { targetRoll: args.roll }) });
      return respond(renderLoadPlan(r), r);
    }),
  );

  register(
    "find_armour",
    {
      title: "Find armour",
      description: `Search every head/body/arms/legs combination that keeps all loadouts in the roll, meets minPoise and minimums, and rank by the stats asked for (most important first; 1 point = 1% negation = 10 resistance or poise; optional weights). Stats: ${ARMOUR_STATS.join(", ")}. Use fixed to lock pieces, exclude to ban pieces, excludeNegativeEffects to skip pieces with drawbacks. Ladder-banned pieces are skipped unless ladderLegal is false. Returns up to 25 sets with weight, poise, negation, armour resistances, piece effects and equip load per loadout. One set per call answers one question; for a set of swap sets, call it once per purpose.`,
      inputSchema: {
        build: buildInput,
        loadouts: loadoutsIn,
        roll: rollIn,
        minPoise: z.number().min(0).optional().describe("Minimum armour poise (talismans like Bull-Goat's not included)."),
        rankBy: z.array(z.union([statIn, z.object({ stat: statIn, weight: z.number().positive().optional() })])).min(1).describe("e.g. [\"pierce\",\"slash\",\"robustness\"] or [{stat:\"strike\",weight:1}]."),
        minimums: z.partialRecord(statIn, z.number()).optional().describe("Hard floors, e.g. {strike: 33} (negation %) or {focus: 150} (armour resistance)."),
        fixed: z.object({ head: z.string().optional(), body: z.string().optional(), arms: z.string().optional(), legs: z.string().optional() }).optional(),
        exclude: z.array(z.string()).optional(),
        excludeNegativeEffects: z.boolean().optional(),
        ladderLegal: z.boolean().optional(),
        top: z.number().int().min(1).max(25).optional(),
      },
    },
    (args) => guard(() => {
      const r = findArmour(ctx.data, ctx.ruleset, build(args.build, "build"), args as never);
      return respond(renderFindArmour(r), r);
    }),
  );

  register(
    "compare_sets",
    {
      title: "Compare armour sets",
      description: "Armour sets side by side: weight, poise, negation %, armour resistances, piece effects, and each stat's gain/loss against the first set (baseline \"first\") or the set before it (\"previous\"). With a build (and loadouts), also each set's equip load % and roll; slots a set leaves out keep the build's piece.",
      inputSchema: {
        sets: z.array(z.object({ label: z.string().optional(), head: z.string().nullable().optional(), body: z.string().nullable().optional(), arms: z.string().nullable().optional(), legs: z.string().nullable().optional() })).min(1).max(20),
        baseline: z.enum(["first", "previous"]).optional(),
        build: buildInput.optional(),
        loadouts: loadoutsIn,
      },
    },
    (args) => guard(() => {
      const r = compareSets(ctx.data, args.sets, { ...(args.baseline && { baseline: args.baseline }), ...(args.build !== undefined && { build: build(args.build, "build") }), ...(args.loadouts && { loadouts: args.loadouts as never }) });
      return respond(renderCompareSets(r), r);
    }),
  );

  register(
    "poise_check",
    {
      title: "Poise check",
      description: `Does the defender's poise survive the attacker's attack, or a string of attacks hit back-to-back? Hit-by-hit poise damage, where the stagger happens, and the poise (and armour poise, with and without Bull-Goat's Talisman) needed to tank it all. Use list_attacks for attack names. ${NEVER_INVENT}`,
      inputSchema: { attacker: buildInput, attacks: z.array(attackInput).min(1).max(10), defender: buildInput, defenderLoadout: loadoutIn.optional() },
    },
    (args) => guard(() => {
      const r = poiseCheck(ctx.data, build(args.attacker, "attacker"), args.attacks.map(toChoice), build(args.defender, "defender"), { ...(args.defenderLoadout && { defenderLoadout: args.defenderLoadout as never }) });
      return respond(renderPoiseCheck(r), r);
    }),
  );

  // ---- matchup tools (matchup_report, what_if, armour_vs_opponent, status_procs, frame_data, trade_timing) ---------------------
  const side = (b: unknown, l: unknown, label: string) => ({ build: build(b, label), ...(l ? { loadout: l as never } : {}) });
  const scenarioIn = z.enum(["base", "duel-start", "low-hp"]).optional().describe("Default duel-start: full HP, talismans and tears on.");
  const attacksIn = z.array(attackInput).max(20).optional().describe("Attacks to compare (list_attacks gives names). Default: the main weapon's key attacks — R1, R2, running, rolling, jumping (1H and 2H) and its skill.");
  const editsIn = z.object({
    setStats: z.partialRecord(statEnum, z.number().int()).optional(),
    addStats: z.partialRecord(statEnum, z.number().int()).optional(),
    armour: z.object({ head: z.string().nullable().optional(), body: z.string().nullable().optional(), arms: z.string().nullable().optional(), legs: z.string().nullable().optional() }).optional(),
    weapons: z.array(z.object({ hand: z.enum(["right", "left"]), slot: z.number().int().min(1).max(3), weapon: z.string().nullable().optional(), infusion: z.string().optional(), ashOfWar: z.string().nullable().optional() })).optional(),
    talismans: z.array(z.string()).max(4).optional(),
    swapTalismans: z.array(z.object({ from: z.string(), to: z.string().nullable() })).optional(),
    tears: z.array(z.string()).optional(),
    buffs: z.array(z.string()).optional(),
  }).describe("Same as edit_build's edits.");

  register(
    "matchup_report",
    {
      title: "Matchup report",
      description: `Both builds' key attacks both ways in one call: damage per attack, attacks to kill, poise damage and whether the first hit staggers, status buildup and attacks to proc. Each side can have a loadout. Notes ladder-rule problems instead of refusing. ${NEVER_INVENT}`,
      inputSchema: { buildA: buildInput, buildB: buildInput, loadoutA: loadoutIn.optional(), loadoutB: loadoutIn.optional(), attacksA: attacksIn, attacksB: attacksIn, scenario: scenarioIn },
    },
    (args) => guard(() => {
      const r = matchupReport(ctx.data, ctx.ruleset, side(args.buildA, args.loadoutA, "A"), side(args.buildB, args.loadoutB, "B"), {
        ...(args.attacksA && { attacksA: args.attacksA.map(toChoice) }), ...(args.attacksB && { attacksB: args.attacksB.map(toChoice) }), ...(args.scenario && { scenario: args.scenario }),
      });
      return respond(renderMatchup(r), r);
    }),
  );

  register(
    "what_if",
    {
      title: "What if I change my build",
      description: `The same matchup before and after a change to build A (edits as in edit_build, e.g. addStats {vig:-2, dex:2} or a different helm): damage dealt and taken per attack, attacks to kill, stagger changes, HP and poise. Returns the edited build.${KEEP_WITH_EDIT} ${NEVER_INVENT}`,
      inputSchema: { buildA: buildInput, edits: editsIn, buildB: buildInput, loadoutA: loadoutIn.optional(), loadoutB: loadoutIn.optional(), attacksA: attacksIn, attacksB: attacksIn, scenario: scenarioIn },
    },
    (args) => guard(() => {
      const r = whatIf(ctx.data, ctx.ruleset, side(args.buildA, args.loadoutA, "A"), args.edits as never, side(args.buildB, args.loadoutB, "B"), {
        ...(args.attacksA && { attacksA: args.attacksA.map(toChoice) }), ...(args.attacksB && { attacksB: args.attacksB.map(toChoice) }), ...(args.scenario && { scenario: args.scenario }),
      });
      return respond(renderWhatIf(r), r);
    }),
  );

  register(
    "armour_vs_opponent",
    {
      title: "Armour vs an opponent",
      description: `Real damage taken from the opponent's attacks wearing each armour set (up to 10), with attacks to kill you and whether you're staggered — better than comparing negation %. Slots a set leaves out keep your build's piece. ${NEVER_INVENT}`,
      inputSchema: {
        build: buildInput, loadout: loadoutIn.optional(),
        sets: z.array(z.object({ label: z.string().optional(), head: z.string().nullable().optional(), body: z.string().nullable().optional(), arms: z.string().nullable().optional(), legs: z.string().nullable().optional() })).min(1).max(10),
        opponent: buildInput, opponentLoadout: loadoutIn.optional(), attacks: attacksIn, scenario: scenarioIn,
      },
    },
    (args) => guard(() => {
      const r = armourVsOpponent(ctx.data, side(args.build, args.loadout, "me"), args.sets, side(args.opponent, args.opponentLoadout, "opponent"), {
        ...(args.attacks && { attacks: args.attacks.map(toChoice) }), ...(args.scenario && { scenario: args.scenario }),
      });
      return respond(renderArmourVs(r), r);
    }),
  );

  register(
    "status_procs",
    {
      title: "Status procs",
      description: `How many of an attack it takes to proc bleed, frost, poison, rot, sleep or madness on the defender, and the proc damage. With secondsBetweenAttacks, buildup drains at the game's player rate between attacks (the gap is your input: recovery time isn't in the damage data). ${NEVER_INVENT}`,
      inputSchema: { attacker: buildInput, attack: attackInput, defender: buildInput, attackerLoadout: loadoutIn.optional(), defenderLoadout: loadoutIn.optional(), secondsBetweenAttacks: z.number().min(0).optional(), scenario: scenarioIn },
    },
    (args) => guard(() => {
      const r = statusProcs(ctx.data, side(args.attacker, args.attackerLoadout, "attacker"), toChoice(args.attack), side(args.defender, args.defenderLoadout, "defender"), {
        ...(args.secondsBetweenAttacks !== undefined && { secondsBetweenAttacks: args.secondsBetweenAttacks }), ...(args.scenario && { scenario: args.scenario }),
      });
      return respond(renderStatusProcs(r), r);
    }),
  );

  register(
    "frame_data",
    {
      title: "Frame data",
      description: "An attack's frames (60 fps, planner numbering): startup, active frames, hyper armour, counter-hit and parry windows, and recovery — when dodge, block and attacks are possible again. With opponent + opponentAttack: which of your attacks land before they can dodge or block after theirs (punish check; assumes you start the frame after their last active frame and ignores your own recovery — A14). Input delay is additive frames.",
      inputSchema: { build: buildInput, attacks: z.array(attackInput).min(1).max(20), opponent: buildInput.optional(), opponentAttack: attackInput.optional(), inputDelay: z.number().int().min(0).optional() },
    },
    (args) => guard(() => {
      const r = frameDataTool(ctx.data, build(args.build, "build"), args.attacks.map(toChoice), {
        ...(args.opponent !== undefined && { opponent: build(args.opponent, "opponent") }), ...(args.opponentAttack && { opponentAttack: toChoice(args.opponentAttack) }), ...(args.inputDelay !== undefined && { inputDelay: args.inputDelay }),
      });
      return respond(renderFrameData(r), r);
    }),
  );

  register(
    "trade_timing",
    {
      title: "Trade timing",
      description: `compute_trade across a range of timings: for each offset (B presses N frames after A; negative = before) who wins or whether it's a trade, grouped into ranges. Input delays are additive frames. ${NEVER_INVENT}`,
      inputSchema: {
        buildA: buildInput, buildB: buildInput, attackA: attackInput, attackB: attackInput, loadoutA: loadoutIn.optional(), loadoutB: loadoutIn.optional(),
        from: z.number().int().optional().describe("Default −30."), to: z.number().int().optional().describe("Default 30 (at most 120 apart)."),
        inputDelayA: z.number().int().min(0).optional(), inputDelayB: z.number().int().min(0).optional(), scenario: scenarioIn,
      },
    },
    (args) => guard(() => {
      const r = tradeTiming(ctx.data, side(args.buildA, args.loadoutA, "A"), side(args.buildB, args.loadoutB, "B"), toChoice(args.attackA), toChoice(args.attackB), {
        ...(args.from !== undefined && { from: args.from }), ...(args.to !== undefined && { to: args.to }),
        ...(args.inputDelayA !== undefined && { inputDelayA: args.inputDelayA }), ...(args.inputDelayB !== undefined && { inputDelayB: args.inputDelayB }), ...(args.scenario && { scenario: args.scenario }),
      });
      return respond(renderTradeTiming(r), r);
    }),
  );

  // ---- optimizers (best_infusion, rank_weapons, optimize_stats, optimize_talismans, fix_legality) ----------------------------
  const RANKING = "\"Best\" = most total damage of the listed attacks (one of each, at full HP) into the opponent, then fewer attacks to kill; every result states its ranking.";
  const statArr = z.array(statEnum);

  register(
    "best_infusion",
    {
      title: "Best infusion",
      description: `Every infusion a weapon can take (with its ash of war or default skill) ranked by damage against the opponent, with attacks to kill. Default attacks: the weapon's R1 and R2, 1H and 2H. ${RANKING} ${NEVER_INVENT}`,
      inputSchema: { build: buildInput, opponent: buildInput, hand: z.enum(["right", "left"]).optional(), slot: z.number().int().min(1).max(3).optional(), attacks: attacksIn, loadout: loadoutIn.optional(), opponentLoadout: loadoutIn.optional(), scenario: scenarioIn },
    },
    (args) => guard(() => {
      const r = bestInfusion(ctx.data, side(args.build, args.loadout, "me"), side(args.opponent, args.opponentLoadout, "opponent"), {
        ...(args.hand && { hand: args.hand }), ...(args.slot && { slot: args.slot }), ...(args.attacks && { attacks: args.attacks.map(toChoice) }), ...(args.scenario && { scenario: args.scenario }),
      });
      return respond(renderOptimize("Best infusion", r), r);
    }),
  );

  register(
    "rank_weapons",
    {
      title: "Rank weapons",
      description: `Weapons (a list, or a whole category like "Katana") ranked by one attack's damage against the opponent, each at its best infusion (or Standard). With loadouts, weapons too heavy for the roll in any loadout are skipped. Up to 80 weapons per call. ${RANKING} ${NEVER_INVENT}`,
      inputSchema: {
        build: buildInput, opponent: buildInput, attack: z.string().describe("e.g. \"1h R1 1\", \"2h R2 1 Release\"."),
        weapons: z.array(z.string()).max(80).optional(), category: z.string().optional(),
        hand: z.enum(["right", "left"]).optional(), slot: z.number().int().min(1).max(3).optional(), bestInfusion: z.boolean().optional(),
        loadouts: loadoutsIn, roll: rollIn, top: z.number().int().min(1).max(50).optional(), loadout: loadoutIn.optional(), opponentLoadout: loadoutIn.optional(), scenario: scenarioIn,
      },
    },
    (args) => guard(() => {
      const r = rankWeapons(ctx.data, side(args.build, args.loadout, "me"), side(args.opponent, args.opponentLoadout, "opponent"), {
        attack: args.attack, ...(args.weapons && { weapons: args.weapons }), ...(args.category && { category: args.category }), ...(args.hand && { hand: args.hand }), ...(args.slot && { slot: args.slot }),
        ...(args.bestInfusion !== undefined && { bestInfusion: args.bestInfusion }), ...(args.loadouts && { loadouts: args.loadouts as never }), ...(args.roll && { roll: args.roll }), ...(args.top && { top: args.top }), ...(args.scenario && { scenario: args.scenario }),
      });
      return respond(renderOptimize("Weapons", r), r);
    }),
  );

  register(
    "optimize_stats",
    {
      title: "Optimise stats",
      description: `Best split of the points in 2–4 stats (rune level unchanged) against the opponent, e.g. free ["str","dex"] or ["vig","dex"] with min {vig: 55}. Keeps every stat within the class base / min / max and the attacking weapons' requirements met (two-handed attacks get ×1.5 strength). Shows the current split for comparison. ${RANKING} ${NEVER_INVENT}`,
      inputSchema: {
        build: buildInput, opponent: buildInput, free: statArr.min(2).max(4).optional(), attacks: attacksIn,
        min: z.partialRecord(statEnum, z.number().int()).optional(), max: z.partialRecord(statEnum, z.number().int()).optional(),
        top: z.number().int().min(1).max(20).optional(), loadout: loadoutIn.optional(), opponentLoadout: loadoutIn.optional(), scenario: scenarioIn,
      },
    },
    (args) => guard(() => {
      const r = optimizeStats(ctx.data, ctx.ruleset, side(args.build, args.loadout, "me"), side(args.opponent, args.opponentLoadout, "opponent"), {
        ...(args.free && { free: args.free }), ...(args.attacks && { attacks: args.attacks.map(toChoice) }), ...(args.min && { min: args.min }), ...(args.max && { max: args.max }), ...(args.top && { top: args.top }), ...(args.scenario && { scenario: args.scenario }),
      });
      return respond(renderOptimize("Stat split", r), r);
    }),
  );

  register(
    "optimize_talismans",
    {
      title: "Optimise talismans",
      description: `Best 4 talismans for goal "damage" (your attacks into the opponent) or "defence" (most attacks for them to kill you, then least damage taken). Keeps fixed talismans, skips excluded, ladder-banned and conflicting ones, and keeps the build in the roll. ${NEVER_INVENT}`,
      inputSchema: {
        build: buildInput, opponent: buildInput, goal: z.enum(["damage", "defence"]).optional(), attacks: attacksIn.describe("Your attacks for damage, the opponent's for defence. Default: the main weapon's R1/R2."),
        fixed: z.array(z.string()).max(4).optional(), exclude: z.array(z.string()).optional(), roll: rollIn, top: z.number().int().min(1).max(20).optional(), opponentLoadout: loadoutIn.optional(), scenario: scenarioIn,
      },
    },
    (args) => guard(() => {
      const r = optimizeTalismans(ctx.data, ctx.ruleset, side(args.build, undefined, "me"), side(args.opponent, args.opponentLoadout, "opponent"), {
        ...(args.goal && { goal: args.goal }), ...(args.attacks && { attacks: args.attacks.map(toChoice) }), ...(args.fixed && { fixed: args.fixed }), ...(args.exclude && { exclude: args.exclude }),
        ...(args.roll && { roll: args.roll }), ...(args.top && { top: args.top }), ...(args.scenario && { scenario: args.scenario }),
      });
      return respond(renderOptimize("Talismans", r), r);
    }),
  );

  register(
    "fix_legality",
    {
      title: "Fix ladder legality",
      description: `Why a build isn't ladder-legal and the edits that fix it (edit_build format): remove banned talismans, tears, buffs, armour, ashes or weapons, and bring rune level to the ruleset's (vigor toward 60 first, then the main damage stat). Re-checks the result and lists anything left for the player to decide. ${REUSE}`,
      inputSchema: { build: buildInput },
    },
    (args) => guard(() => {
      const r = fixLegality(ctx.data, ctx.ruleset, build(args.build, "build"));
      return respond(renderFixLegality(r), r);
    }),
  );

  return { server, handlers };
}

/** Startup self-test for /health: data loaded and the planner-verified 286/243 reproduce. */
export function selfTest(): { ok: boolean; detail: string } {
  try {
    const ctx: Context = { data: loadGameData(), ruleset: loadLadderRuleset() };
    const armour = { head: "Verdigris Helm", body: "Verdigris Armor", arms: "Verdigris Gauntlets", legs: "Verdigris Greaves" };
    const mk = (str: number, dex: number, infusion: string): Build => ({ class: "Heavy Knight", stats: { vig: 60, mnd: 8, end: 40, str, dex, int: 7, fth: 8, arc: 9 }, rightHand: [{ weapon: "Shamshir", infusion, upgrade: 25 }], armour, talismans: [], buffs: [] });
    const r = apiHit(ctx, mk(59, 13, "Heavy"), mk(15, 57, "Keen"), { choiceA: { attack: "2h R1 1" } });
    const a = "total" in r.aToB ? r.aToB.total : null;
    const b = "total" in r.bToA ? r.bToA.total : null;
    return a === 286 && b === 243 ? { ok: true, detail: "golden 286/243 reproduced" } : { ok: false, detail: `self-test got ${a}/${b}, expected 286/243` };
  } catch (e) {
    return { ok: false, detail: `self-test failed: ${(e as Error).message}` };
  }
}
