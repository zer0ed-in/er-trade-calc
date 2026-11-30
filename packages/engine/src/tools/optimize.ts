// Optimizers: best_infusion, rank_weapons, optimize_stats, optimize_talismans, fix_legality.
// Each tries options and scores them with the engine (computeAttack against the opponent); "best" is always stated in the result:
// the sum of the chosen attacks' damage (one attack each, full HP, duel start unless another scenario is given). Ties → fewer
// attacks to kill. Nothing here changes a formula.
import type { AssumptionId } from "../assumptions.ts";
import { resolveArWeapon } from "../ar/weapon-ar.ts";
import { listAttacks, slotSkillName, type AttackChoice, type Hand } from "../attacks/attacks.ts";
import { computeAttack } from "../duel/attack-result.ts";
import { prepareFighter, type Fighter } from "../duel/fighter.ts";
import type { ScenarioName } from "../effects/effects.ts";
import { footer, resultMeta } from "../explain/explain.ts";
import { INFUSIONS, type GameData } from "../game-data.ts";
import { NEUTRAL_SITUATION } from "../hit/hit.ts";
import { checkLegality, psnOnlyNote, runeLevelRule, type LadderRuleset } from "../legality/ladder.ts";
import { runeLevel } from "../stats/stats.ts";
import { mainDamageStat } from "../sweep/sweep.ts";
import { EngineError, STAT_KEYS, type Build, type ResultMeta, type StatKey, type Stats, type WeaponSlot } from "../types.ts";
import { editBuild, unmetRequirements, type BuildEdits } from "./edit.ts";
import { applyLoadout, ROLL_LIMIT_PCT, type Loadout, type Roll } from "./loadout.ts";
import { attackRows, type AttackRow, type SideSetup } from "./matchup.ts";
import { normaliseBuild, resolveName } from "./names.ts";
import { resolveAttack } from "../attacks/attacks.ts";

export interface Candidate {
  label: string;
  /** Sum of the attacks' damage (the ranking). */
  score: number;
  rows: AttackRow[];
  notes: string[];
  build?: Build;
}

export interface OptimizeResult {
  rankedBy: string;
  current?: Candidate;
  results: Candidate[];
  skipped: string[];
  renamed: string[];
  meta: ResultMeta;
}

const RANKED_BY = "total damage of the listed attacks (one of each, full HP), then fewer attacks to kill";
const scoreOf = (rows: AttackRow[]) => rows.reduce((a, r) => a + (r.damage ?? 0), 0);
const htkOf = (rows: AttackRow[]) => rows.reduce((a, r) => a + (r.attacksToKill ?? 999), 0);
const byScore = (a: Candidate, b: Candidate) => b.score - a.score || htkOf(a.rows) - htkOf(b.rows);

function setup(data: GameData, s: SideSetup, renamed: string[]): Build {
  const n = normaliseBuild(data, s.build);
  renamed.push(...n.renamed);
  return applyLoadout(data, n.build, s.loadout, renamed);
}
const fighter = (data: GameData, b: Build, scenario: ScenarioName, label: string) => prepareFighter(data, b, { scenario }, b.name ?? label);

/** Score one attacker build against a defender: rows for the attacks + total. Engine errors become notes. */
function evaluate(data: GameData, attacker: Build, defender: Fighter, attacks: AttackChoice[], scenario: ScenarioName, used: Set<AssumptionId>, label: string, notes: string[] = []): Candidate {
  const f = fighter(data, attacker, scenario, "A");
  const rows = attackRows(data, f, defender, attacks, used);
  const unmet = unmetRequirements(data, attacker, f.stats);
  return { label, score: scoreOf(rows), rows, notes: [...notes, ...unmet.map((u) => `requirement: ${u}`), ...rows.filter((r) => r.error).map((r) => `${r.attack}: ${r.error}`)] };
}

const slotOf = (b: Build, hand: Hand, slot: number) => (hand === "right" ? b.rightHand : b.leftHand ?? [])[slot];
const withSlot = (b: Build, hand: Hand, slot: number, s: WeaponSlot | null): Build => {
  const list = [...(hand === "right" ? b.rightHand : b.leftHand ?? [])];
  while (list.length <= slot) list.push(null);
  list[slot] = s;
  return hand === "right" ? { ...b, rightHand: list } : { ...b, leftHand: list };
};

/** Infusions a weapon can take with its skill (ash of war or default skill), per the game's ash rules. */
export function allowedInfusions(data: GameData, slot: WeaponSlot): string[] {
  if (data.arWeapons.has(`${slot.weapon}|-1`)) return ["Standard"];
  const ash = slotSkillName(data, slot);
  const byAsh = ash ? data.raw.ashCompat.weapons[slot.weapon]?.ashes[ash] : undefined;
  return INFUSIONS.filter((inf) => (byAsh ? byAsh.includes(inf) : true) && data.arWeapons.has(`${slot.weapon}|${INFUSIONS.indexOf(inf)}`));
}

/** Default attacks for one weapon slot: its R1 and R2 (1H and 2H) where it has them. */
function slotAttacks(data: GameData, b: Build, hand: Hand, slot: number): AttackChoice[] {
  const l = listAttacks(data, b).find((x) => x.hand === hand && x.slot === slot);
  if (!l) throw new EngineError(`No weapon in the ${hand} hand, slot ${slot + 1}.`, "invalid-option");
  const names = new Set(l.attacks.map((a) => a.name));
  const pick = ["1h R1 1", "1h R2 1 Release", "2h R1 1", "2h R2 1 Release", "Offhand L1 1"].filter((n) => names.has(n));
  if (!pick.length) throw new EngineError(`${l.weapon} has no R1/R2 to compare; pass attacks.`, "invalid-option");
  return pick.map((attack) => ({ attack, hand, slot }));
}

/**
 * The power-stance attack to add to the default ranking (zer0, 2026-11-30: a Treespear pair's L1 was never scored unless the AI named
 * it). Added when both hands' first weapons share a weapon category and the left one has "Paired L1 1". Same category is our rule for
 * "can power-stance" (docs/09 Q: the game data we copy has no eligibility flag; isDualBlade marks twin weapons, not pairs); it only
 * decides which attacks the default ranks, never damage.
 */
function pairedDefault(data: GameData, b: Build): AttackChoice[] {
  const right = b.rightHand[0], left = b.leftHand?.[0];
  if (!right || !left) return [];
  const cat = (w: string) => data.weaponMeta.get(w)?.category;
  if (!cat(right.weapon) || cat(right.weapon) !== cat(left.weapon)) return [];
  const l = listAttacks(data, b).find((x) => x.hand === "left" && x.slot === 0);
  return l?.attacks.some((a) => a.name === "Paired L1 1") ? [{ attack: "Paired L1 1", hand: "left", slot: 0 }] : [];
}
/** Default attacks for a whole build: the right weapon's R1/R2 (slotAttacks) plus the paired L1 when it power-stances. */
const buildAttacks = (data: GameData, b: Build): AttackChoice[] => [...slotAttacks(data, b, "right", 0), ...pairedDefault(data, b)];

// ---- best_infusion --------------------------------------------------------------------------------

export function bestInfusion(
  data: GameData, me: SideSetup, opponent: SideSetup,
  opts: { hand?: Hand; slot?: number; attacks?: AttackChoice[]; scenario?: ScenarioName } = {},
): OptimizeResult {
  const renamed: string[] = [];
  const scenario = opts.scenario ?? "duel-start";
  const hand = opts.hand ?? "right";
  const slot = (opts.slot ?? 1) - 1;
  const mine = setup(data, me, renamed);
  const cur = slotOf(mine, hand, slot);
  if (!cur) throw new EngineError(`No weapon in the ${hand} hand, slot ${slot + 1}.`, "invalid-option");
  const defender = fighter(data, setup(data, opponent, renamed), scenario, "B");
  const attacks = (opts.attacks ?? slotAttacks(data, mine, hand, slot)).map((a) => ({ ...a, hand, slot }));
  const used = new Set<AssumptionId>();
  const infusions = allowedInfusions(data, cur);
  const results = infusions.map((inf) => {
    const b = withSlot(mine, hand, slot, { ...cur, infusion: inf });
    return { ...evaluate(data, b, defender, attacks, scenario, used, inf), build: b };
  }).sort(byScore);
  const skill = slotSkillName(data, cur);
  return {
    rankedBy: RANKED_BY,
    current: results.find((r) => r.label === cur.infusion),
    results,
    skipped: infusions.length === 1 ? [`${cur.weapon} can't be infused${data.arWeapons.has(`${cur.weapon}|-1`) ? " (unique weapon)" : ` with ${skill}`}.`] : [],
    renamed: [...new Set(renamed)],
    meta: resultMeta(data.patch, used),
  };
}

// ---- rank_weapons ---------------------------------------------------------------------------------

export function rankWeapons(
  data: GameData, me: SideSetup, opponent: SideSetup,
  opts: { weapons?: string[]; category?: string; attack: string; hand?: Hand; slot?: number; bestInfusion?: boolean; loadouts?: Loadout[]; roll?: Roll; top?: number; scenario?: ScenarioName },
): OptimizeResult {
  const renamed: string[] = [];
  const scenario = opts.scenario ?? "duel-start";
  const hand = opts.hand ?? "right";
  const slot = (opts.slot ?? 1) - 1;
  const top = Math.min(Math.max(opts.top ?? 10, 1), 50);
  let names: string[];
  if (opts.weapons?.length) names = opts.weapons.map((w) => { const x = resolveName(data, "weapon", w); if (x.renamed) renamed.push(x.renamed); return x.name; });
  else if (opts.category) {
    const cats = [...new Set([...data.weaponMeta.values()].map((w) => w.category))];
    const cat = cats.find((c) => c.toLowerCase() === opts.category!.toLowerCase());
    if (!cat) throw new EngineError(`Unknown weapon category "${opts.category}". Categories: ${cats.sort().join(", ")}.`, "unknown-name");
    names = [...data.weaponMeta.values()].filter((w) => w.category === cat).map((w) => w.name);
  } else throw new EngineError("Give weapons (a list) or a category to rank.", "invalid-option");
  if (names.length > 80) throw new EngineError(`At most 80 weapons per call (got ${names.length}).`, "invalid-option");
  const mine = setup(data, me, renamed);
  const defender = fighter(data, setup(data, opponent, renamed), scenario, "B");
  const used = new Set<AssumptionId>();
  const roll = opts.roll ?? "Medium";
  const skipped: string[] = [];
  const results: Candidate[] = [];
  for (const w of names) {
    const meta = data.weaponMeta.get(w)!;
    const base: WeaponSlot = { weapon: w, infusion: "Standard", upgrade: meta.somber ? 10 : 25 };
    let b0: Build;
    try {
      b0 = withSlot(mine, hand, slot, base);
      resolveAttack(data, b0, { attack: opts.attack, hand, slot });
    } catch (e) {
      if (!(e instanceof EngineError)) throw e;
      skipped.push(`${w}: ${e.message.split("\n")[0]}`);
      continue;
    }
    // Weight: every loadout (with this weapon swapped in) must stay in the roll.
    if (opts.loadouts?.length) {
      const over = opts.loadouts.find((l) => prepareFighter(data, withSlot(applyLoadout(data, normaliseBuild(data, me.build).build, l), hand, slot, base), { scenario: "duel-start" }).equipLoad.percent >= ROLL_LIMIT_PCT[roll]);
      if (over) { skipped.push(`${w}: too heavy for ${roll} roll in ${over.label ?? "a loadout"}`); continue; }
    }
    const infs = opts.bestInfusion === false ? ["Standard"] : allowedInfusions(data, base);
    const tries = infs.map((inf) => {
      const b = withSlot(mine, hand, slot, { ...base, infusion: inf });
      return { ...evaluate(data, b, defender, [{ attack: opts.attack, hand, slot }], scenario, used, `${inf === "Standard" ? "" : `${inf} `}${w}`), build: b };
    }).sort(byScore);
    results.push(tries[0]!);
  }
  results.sort(byScore);
  return { rankedBy: `${opts.attack} damage${opts.bestInfusion === false ? "" : " (each weapon at its best infusion)"}, then fewer attacks to kill`, results: results.slice(0, top), skipped, renamed: [...new Set(renamed)], meta: resultMeta(data.patch, used) };
}

// ---- optimize_stats -------------------------------------------------------------------------------

/**
 * Best split of the points currently in `free` stats (rune level unchanged), against the opponent. Every split keeps each stat
 * within [class base or min, 99 or max] and the attacking weapons' requirements met. Exhaustive when the splits are few;
 * otherwise a coarse grid then a ±step refine around the best (stated in the result).
 */
export function optimizeStats(
  data: GameData, ruleset: LadderRuleset, me: SideSetup, opponent: SideSetup,
  opts: { free?: StatKey[]; attacks?: AttackChoice[]; min?: Partial<Stats>; max?: Partial<Stats>; top?: number; scenario?: ScenarioName } = {},
): OptimizeResult {
  const renamed: string[] = [];
  const scenario = opts.scenario ?? "duel-start";
  const mine = setup(data, me, renamed);
  const free = [...new Set(opts.free?.length ? opts.free : (["str", "dex"] as StatKey[]).concat(mainDamageStat(mine)))];
  if (free.length < 2 || free.length > 4) throw new EngineError("free needs 2–4 stats to move points between.", "invalid-option");
  for (const k of free) if (!STAT_KEYS.includes(k)) throw new EngineError(`Unknown stat ${k}.`, "invalid-option");
  const cls = data.classes.get(mine.class)!;
  const lo = Object.fromEntries(free.map((k) => [k, Math.max(cls.base[k], opts.min?.[k] ?? 0)])) as Record<StatKey, number>;
  const hi = Object.fromEntries(free.map((k) => [k, Math.min(99, opts.max?.[k] ?? 99)])) as Record<StatKey, number>;
  const pool = free.reduce((a, k) => a + mine.stats[k], 0);
  const defender = fighter(data, setup(data, opponent, renamed), scenario, "B");
  const attacks = opts.attacks ?? buildAttacks(data, mine);
  // An attack the build can't do at all (wrong name, a Paired/Offhand attack asked from the right hand) used to fail inside every split,
  // so the ranking came back empty with no reason (zer0's Treespear test, 2026-11-30). Check once up front: the error says what's wrong.
  for (const a of attacks) resolveAttack(data, mine, a);
  const used = new Set<AssumptionId>();
  const seen = new Map<string, Candidate | null>();

  const tryStats = (vals: number[]): Candidate | null => {
    const key = vals.join(",");
    if (seen.has(key)) return seen.get(key)!;
    let c: Candidate | null = null;
    if (vals.every((v, i) => v >= lo[free[i]!]! && v <= hi[free[i]!]!)) {
      const stats = { ...mine.stats, ...Object.fromEntries(free.map((k, i) => [k, vals[i]])) } as Stats;
      const b = { ...mine, stats };
      const f = fighter(data, b, scenario, "A");
      // The attacking weapons must meet requirements (two-handed attacks get ×1.5 strength, as the game does).
      const ok = attacks.every((a) => {
        try {
          const atk = resolveAttack(data, b, a);
          const req = data.weaponMeta.get(atk.slot.weapon)!.requirements;
          const have: Record<string, number> = { strength: atk.twoHanded ? Math.floor(f.stats.str * 1.5) : f.stats.str, dexterity: f.stats.dex, intelligence: f.stats.int, faith: f.stats.fth, arcane: f.stats.arc };
          return Object.entries(req).every(([k, v]) => (have[k] ?? 0) >= v);
        } catch { return false; }
      });
      if (ok) c = { ...evaluate(data, b, defender, attacks, scenario, used, free.map((k, i) => `${k} ${vals[i]}`).join(", ")), build: b };
    }
    seen.set(key, c);
    return c;
  };

  // All splits of `pool` over the free stats, on a grid of `step`.
  const splits = (step: number, around?: number[], radius?: number): number[][] => {
    const out: number[][] = [];
    const rec = (i: number, left: number, acc: number[]) => {
      if (i === free.length - 1) { out.push([...acc, left]); return; }
      const k = free[i]!;
      let from = lo[k]!, to = Math.min(hi[k]!, left);
      if (around) { from = Math.max(from, around[i]! - radius!); to = Math.min(to, around[i]! + radius!); }
      for (let v = from; v <= to; v += step) rec(i + 1, left - v, [...acc, v]);
    };
    rec(0, pool, []);
    return out;
  };
  let step = 1;
  while (splits(step).length > 1500) step++;
  let all = splits(step).map(tryStats).filter((c): c is Candidate => !!c);
  if (step > 1 && all.length) {
    const best = [...all].sort(byScore)[0]!;
    const around = free.map((k) => best.build!.stats[k]);
    all = [...all, ...splits(1, around, step).map(tryStats).filter((c): c is Candidate => !!c)];
  }
  const unique = [...new Map(all.map((c) => [c.label, c])).values()].sort(byScore);
  const current = tryStats(free.map((k) => mine.stats[k])) ?? undefined;
  const top = Math.min(Math.max(opts.top ?? 5, 1), 20);
  const legal = checkLegality(ruleset, { data, fighter: fighter(data, mine, scenario, "A") });
  return {
    rankedBy: `${RANKED_BY}; ${pool} points split over ${free.join(", ")} (rune level ${runeLevel(data, mine)} unchanged)${step > 1 ? `; searched in steps of ${step}, then every split within ±${step} of the best` : ", every split tried"}`,
    ...(current && { current }),
    results: unique.slice(0, top),
    skipped: [
      ...(unique.length ? [] : [`no split of these stats meets the attacking weapons' requirements${opts.min || opts.max ? " within the given min/max" : ""}`]),
      ...(legal.runeLevel.ok ? [] : [`note: rune level ${legal.runeLevel.actual}, the ladder needs ${legal.runeLevel.required}`]),
    ],
    renamed: [...new Set(renamed)],
    meta: resultMeta(data.patch, used),
  };
}

// ---- optimize_talismans ---------------------------------------------------------------------------

/**
 * Best talismans for damage dealt (your attacks into the opponent) or for damage taken (their attacks into you), keeping
 * `fixed` ones, skipping ladder-banned ones and conflicts, and keeping the build's roll. Only talismans that change the result on
 * their own are combined (others can't help), then every combination of those is tried.
 */
export function optimizeTalismans(
  data: GameData, ruleset: LadderRuleset, me: SideSetup, opponent: SideSetup,
  opts: { goal?: "damage" | "defence"; attacks?: AttackChoice[]; fixed?: string[]; exclude?: string[]; roll?: Roll; top?: number; scenario?: ScenarioName } = {},
): OptimizeResult {
  const renamed: string[] = [];
  const scenario = opts.scenario ?? "duel-start";
  const goal = opts.goal ?? "damage";
  const r = (n: string) => { const x = resolveName(data, "talisman", n); if (x.renamed) renamed.push(x.renamed); return x.name; };
  const fixed = (opts.fixed ?? []).map(r);
  if (fixed.length > 4) throw new EngineError("At most 4 fixed talismans.", "invalid-option");
  const exclude = new Set((opts.exclude ?? []).map(r));
  const mine = setup(data, me, renamed);
  const opp = setup(data, opponent, renamed);
  const used = new Set<AssumptionId>();
  const roll = opts.roll ?? "Medium";
  const oppF = fighter(data, opp, scenario, "B");
  const attacks = opts.attacks ?? (goal === "damage" ? buildAttacks(data, mine) : buildAttacks(data, opp));
  const score = (talismans: string[]): Candidate | null => {
    const b = { ...mine, talismans };
    const f = fighter(data, b, scenario, "A");
    if (f.equipLoad.percent >= ROLL_LIMIT_PCT[roll]) return null;
    const rows = goal === "damage" ? attackRows(data, f, oppF, attacks, used) : attackRows(data, oppF, f, attacks, used);
    const total = scoreOf(rows);
    return { label: talismans.join(", ") || "none", score: goal === "damage" ? total : -total, rows, notes: [], build: b };
  };
  const conflicts = (a: string, b: string) => (data.talismans.get(a)!.conflicts ?? []).includes(b) || (data.talismans.get(b)!.conflicts ?? []).includes(a);
  const banned = (t: string) => checkLegality(ruleset, { data, fighter: fighter(data, { ...mine, talismans: [t] }, scenario, "A") }).violations.some((v) => v.detail.includes(t));
  const baseline = score(fixed);
  if (!baseline) throw new EngineError(`The fixed talismans already push the build out of ${roll} roll.`, "invalid-option");
  const skipped: string[] = [];
  const useful = [...data.talismans.keys()].filter((t) => {
    if (fixed.includes(t) || exclude.has(t) || fixed.some((f) => conflicts(f, t))) return false;
    if (banned(t)) { return false; }
    const c = score([...fixed, t]);
    return !!c && (c.score > baseline.score + 1e-9 || (goal === "defence" && htkOf(c.rows) > htkOf(baseline.rows)));
  });
  if (useful.length > 22) skipped.push(`Only the 22 talismans that help most on their own were combined (of ${useful.length}).`);
  const pool = useful.map((t) => ({ t, s: score([...fixed, t])!.score })).sort((a, b) => b.s - a.s).slice(0, 22).map((x) => x.t);
  const slots = 4 - fixed.length;
  const results: Candidate[] = [];
  const rec = (start: number, acc: string[]) => {
    if (acc.length) { const c = score([...fixed, ...acc]); if (c) results.push(c); }
    if (acc.length === slots) return;
    for (let i = start; i < pool.length; i++) {
      if (acc.some((x) => conflicts(x, pool[i]!))) continue;
      rec(i + 1, [...acc, pool[i]!]);
    }
  };
  rec(0, []);
  // Keep the full sets first: a 4-talisman set that scores the same as a 3-talisman one is listed after it.
  // Defence ranks by how many attacks it takes them to kill you (HP talismans count), then by damage taken.
  const bySurvival = (a: Candidate, b: Candidate) => htkOf(b.rows) - htkOf(a.rows) || b.score - a.score;
  results.sort((a, b) => (goal === "damage" ? byScore(a, b) : bySurvival(a, b)) || a.label.split(", ").length - b.label.split(", ").length);
  const top = Math.min(Math.max(opts.top ?? 5, 1), 20);
  for (const c of results) if (goal === "defence") c.score = -c.score;
  const current = score(mine.talismans);
  if (current && goal === "defence") current.score = -current.score;
  return {
    rankedBy: goal === "damage" ? `${RANKED_BY} (your attacks)` : "most attacks for the opponent to kill you (sum over their listed attacks), then least damage taken (one of each, full HP)",
    ...(current && { current: { ...current, label: `now: ${current.label}` } }),
    results: results.slice(0, top),
    skipped: [...skipped, ...(useful.length ? [] : ["No talisman changes this result on its own."])],
    renamed: [...new Set(renamed)],
    meta: resultMeta(data.patch, used),
  };
}

export function renderOptimize(title: string, r: OptimizeResult): string {
  const row = (c: Candidate, i: number | string) => [
    `${i}. ${c.label}: ${c.score} total — ${c.rows.map((x) => `${x.attack} ${x.damage ?? "?"}${x.attacksToKill ? ` (${x.attacksToKill} to kill)` : ""}`).join("; ")}`,
    ...c.notes.map((n) => `   ${n}`),
  ];
  return [
    ...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []),
    `${title}. Ranked by ${r.rankedBy}.`,
    ...(r.current ? row(r.current, "Current") : []),
    ...r.results.flatMap((c, i) => row(c, i + 1)),
    ...r.skipped,
    "", ...footer(r.meta),
  ].join("\n");
}

// ---- fix_legality ---------------------------------------------------------------------------------

export interface FixLegalityResult {
  legalNow: boolean;
  /** Set when the build is legal only on PSN (RL 164 at 99 vigor). */
  notes: string[];
  problems: string[];
  /** Edits (edit_build format) that fix what can be fixed automatically. */
  edits: BuildEdits;
  fixes: string[];
  /** Problems the edits don't fix (need the player's choice). */
  remaining: string[];
  legalAfter: boolean;
  build: Build;
  renamed: string[];
  meta: ResultMeta;
}

/**
 * What makes a build ladder-illegal and the smallest edits that fix it: remove banned talismans, tears, buffs, armour pieces and
 * banned ashes/weapons; bring rune level to the ruleset's by moving points in the main damage stat (or vigor up to 60 first when
 * points must be added). Light load and anything else are reported, not changed.
 */
export function fixLegality(data: GameData, ruleset: LadderRuleset, input: Build): FixLegalityResult {
  const { build, renamed } = normaliseBuild(data, input);
  const f = fighter(data, build, "duel-start", "build");
  const rep = checkLegality(ruleset, { data, fighter: f });
  const problems = [...rep.violations.map((v) => `${v.rule}: ${v.detail}`), ...(!rep.runeLevel.ok ? [`rune level ${rep.runeLevel.actual}, needs ${runeLevelRule(rep.runeLevel)}`] : [])];
  const edits: BuildEdits = {};
  const fixes: string[] = [];
  const remaining: string[] = [];
  const talismans = [...build.talismans], tears = [...(build.tears ?? [])], buffs = [...build.buffs];
  const handled: string[] = [];
  for (const v of rep.violations) {
    const d = v.detail;
    if (handled.some((n) => d.includes(n))) continue; // e.g. Shard of Alexander breaks two rules; one removal fixes both
    const t = talismans.find((x) => d.includes(x));
    const tear = tears.find((x) => d.includes(x));
    const buff = buffs.find((x) => d.includes(x));
    const slot = (["head", "body", "arms", "legs"] as const).find((s) => build.armour[s] && d.includes(build.armour[s]!));
    if (t) { talismans.splice(talismans.indexOf(t), 1); handled.push(t); fixes.push(`remove talisman ${t}`); }
    else if (tear) { tears.splice(tears.indexOf(tear), 1); handled.push(tear); fixes.push(`remove tear ${tear}`); }
    else if (buff) { buffs.splice(buffs.indexOf(buff), 1); handled.push(buff); fixes.push(`remove ${buff}`); }
    else if (slot) { (edits.armour ??= {})[slot] = null; handled.push(build.armour[slot]!); fixes.push(`take off ${build.armour[slot]} (find_armour can pick a replacement)`); }
    else {
      const w = [...build.rightHand.map((s, i) => ({ s, hand: "right" as const, i })), ...(build.leftHand ?? []).map((s, i) => ({ s, hand: "left" as const, i }))]
        .find((x) => x.s && (d.includes(`ash of war ${x.s.ashOfWar} on ${x.s.weapon}`) || d.startsWith(`${x.s.weapon} in the`)));
      if (w?.s && d.startsWith("ash of war")) { (edits.weapons ??= []).push({ hand: w.hand, slot: w.i + 1, ashOfWar: null }); handled.push(`ash of war ${w.s.ashOfWar} on ${w.s.weapon}`); fixes.push(`remove ${w.s.ashOfWar} from ${w.s.weapon}`); }
      else if (w?.s) { (edits.weapons ??= []).push({ hand: w.hand, slot: w.i + 1, weapon: null }); handled.push(`${w.s.weapon} in the`); fixes.push(`unequip ${w.s.weapon}`); }
    }
  }
  if (talismans.length !== build.talismans.length) edits.talismans = talismans;
  if (tears.length !== (build.tears ?? []).length) edits.tears = tears;
  if (buffs.length !== build.buffs.length) edits.buffs = buffs;
  if (!rep.runeLevel.ok) {
    let diff = rep.runeLevel.required - rep.runeLevel.actual;
    const add: Partial<Stats> = {};
    // Vigor 60 is the usual target: fill it first when adding points, and take from vigor above 60 first when removing them.
    if (diff > 0 && build.stats.vig < 60) { const v = Math.min(diff, 60 - build.stats.vig); add.vig = v; diff -= v; }
    if (diff < 0 && build.stats.vig > 60) { const v = Math.max(diff, 60 - build.stats.vig); add.vig = v; diff -= v; }
    const main = mainDamageStat(build);
    if (diff) add[main] = (add[main] ?? 0) + diff;
    edits.addStats = add;
    fixes.push(`rune level ${rep.runeLevel.actual} → ${rep.runeLevel.required}: ${Object.entries(add).map(([k, v]) => `${k} ${v! > 0 ? "+" : ""}${v}`).join(", ")}`);
  }
  let after = build, legalAfter = rep.legal;
  try {
    const e = editBuild(data, ruleset, build, edits);
    after = e.build;
    const rep2 = checkLegality(ruleset, { data, fighter: fighter(data, after, "duel-start", "build") });
    legalAfter = rep2.legal;
    // What's left is whatever the re-check still finds (the edits' own result, not a guess).
    remaining.push(...rep2.violations.map((v) => `${v.rule}: ${v.detail}`), ...(!rep2.runeLevel.ok ? [`rune level ${rep2.runeLevel.actual}, needs ${rep2.runeLevel.required}`] : []));
  } catch (e) {
    if (!(e instanceof EngineError)) throw e;
    remaining.push(`the suggested edits failed: ${e.message}`);
    legalAfter = false;
  }
  return { legalNow: rep.legal, notes: psnOnlyNote(rep.runeLevel), problems, edits, fixes, remaining, legalAfter, build: after, renamed, meta: resultMeta(data.patch, []) };
}

export function renderFixLegality(r: FixLegalityResult): string {
  return [
    ...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []),
    r.legalNow ? `Already ladder-legal.${r.notes.length ? ` Note: ${r.notes.join("; ")}.` : ""}` : `Not ladder-legal: ${r.problems.join("; ")}`,
    ...(r.fixes.length ? [`Fixes: ${r.fixes.join("; ")}`, `Edits (edit_build format): ${JSON.stringify(r.edits)}`] : []),
    ...(r.remaining.length ? [`Still to decide: ${r.remaining.join("; ")}`] : []),
    r.legalNow ? "" : `After the fixes: ${r.legalAfter ? "legal" : "still not legal"}.`,
    "", ...footer(r.meta),
  ].join("\n");
}
