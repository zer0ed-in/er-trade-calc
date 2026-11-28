// find_armour and compare_sets. find_armour searches every head × body × arms × legs combination that fits the build's loadouts
// (equip load roll), meets a minimum poise and stat minimums, and ranks them by the stats asked for. Exact for the ranking it states:
//  - a piece is dropped only if at least N other pieces in its slot (N = results asked for) are each at least as light with at least
//    as much poise and every ranked/minimum stat; pieces that change equip load (endurance, max load) are always kept;
//  - combinations are cut early only when they're already too heavy, can't reach the poise/minimums, or can't beat the current top N.
// Weight limits come from the engine (same numbers as load_planner); the top results are re-checked with full engine passes.
import { footer, resultMeta } from "../explain/explain.ts";
import { pvpValue } from "../effects/effects.ts";
import type { GameData } from "../game-data.ts";
import { checkLegality, type LadderRuleset } from "../legality/ladder.ts";
import { prepareFighter } from "../duel/fighter.ts";
import { baseMaxEquipLoad } from "../stats/stats.ts";
import { EngineError, type ArmourPiece, type Build, type NegationType, type ResultMeta } from "../types.ts";
import { loadoutFighter, loadoutLabel, round2, ROLL_LIMIT_PCT, type Loadout, type Roll } from "./loadout.ts";
import { normaliseBuild, resolveName, type ArmourSlot } from "./names.ts";

export const NEGATION_STATS = ["standard", "slash", "strike", "pierce", "magic", "fire", "lightning", "holy"] as const;
export const RESISTANCE_STATS = ["immunity", "robustness", "focus", "vitality"] as const;
export type ArmourStat = NegationType | (typeof RESISTANCE_STATS)[number] | "poise";
export const ARMOUR_STATS: readonly ArmourStat[] = [...NEGATION_STATS, ...RESISTANCE_STATS, "poise"];
const SLOTS: ArmourSlot[] = ["head", "body", "arms", "legs"];

const isNegation = (s: ArmourStat): s is NegationType => (NEGATION_STATS as readonly string[]).includes(s);
const isResistance = (s: ArmourStat) => (RESISTANCE_STATS as readonly string[]).includes(s);

/** Ranking points per unit: 1 point = 1% negation = 10 resistance = 10 poise. Explicit weights multiply these. */
const UNIT: Record<string, number> = { poise: 0.1, immunity: 0.1, robustness: 0.1, focus: 0.1, vitality: 0.1 };
const unitOf = (s: ArmourStat) => (isNegation(s) ? 1 : UNIT[s]!);

/** Additive resistance effects of a piece (e.g. Divine Bird Helm Focus −45). Item value, not the planner's tick-halved one (docs/09 Q14). */
function resistanceEffect(p: ArmourPiece, k: string): number {
  const attr = k[0]!.toUpperCase() + k.slice(1);
  return p.effects.filter((e) => e.attribute === attr && e.model === "additive" && !e.conditions?.length).reduce((a, e) => a + pvpValue(e), 0);
}
const resistanceOf = (p: ArmourPiece, k: string) => (p.resistances?.[k as "immunity"] ?? 0) + resistanceEffect(p, k);

export interface SetStats {
  pieces: { slot: ArmourSlot; name: string }[];
  weight: number;
  poise: number;
  negationPct: Record<NegationType, number>;
  /** Armour's part of each resistance (your level and stats add the rest — build_summary shows totals). */
  resistances: Record<(typeof RESISTANCE_STATS)[number], number>;
  /** Effects of the pieces (stat bonuses, negatives), so a set's side effects are visible. */
  effects: string[];
}

export function setStats(pieces: ArmourPiece[]): SetStats {
  const neg = (k: NegationType) => Math.round(1e4 * (1 - pieces.reduce((m, p) => m * p.cutRate[k], 1))) / 100;
  return {
    pieces: pieces.map((p) => ({ slot: p.slot, name: p.name })),
    weight: round2(pieces.reduce((a, p) => a + p.weight, 0)),
    poise: pieces.reduce((a, p) => a + p.poise, 0),
    negationPct: Object.fromEntries(NEGATION_STATS.map((k) => [k, neg(k)])) as Record<NegationType, number>,
    resistances: Object.fromEntries(RESISTANCE_STATS.map((k) => [k, pieces.reduce((a, p) => a + resistanceOf(p, k), 0)])) as SetStats["resistances"],
    effects: pieces.flatMap((p) => p.effects.map((e) => `${p.name}: ${e.attribute} ${e.model === "multiplicative" ? `×${pvpValue(e)}` : `${pvpValue(e) > 0 ? "+" : ""}${pvpValue(e)}`}${e.conditions?.length ? ` (${e.conditions.join(", ")})` : ""}${e.type === "negative" ? " [negative]" : ""}`)),
  };
}

const statValue = (s: SetStats, k: ArmourStat) => (k === "poise" ? s.poise : isNegation(k) ? s.negationPct[k] : s.resistances[k as "immunity"]);

// ---- find_armour --------------------------------------------------------------------------------

export interface RankBy {
  stat: ArmourStat;
  /** Multiplies the stat's points (default by position: 1, 0.9, 0.8, … — first listed matters most). */
  weight?: number;
}

export interface FindArmourOptions {
  loadouts?: Loadout[];
  /** Roll every loadout must stay in (default Medium). */
  roll?: Roll;
  /** Minimum armour poise (talisman multipliers such as Bull-Goat's not included). */
  minPoise?: number;
  /** Stats to rank by, most important first. */
  rankBy: (ArmourStat | RankBy)[];
  /** Hard floors, e.g. { strike: 33 } (negation %), { robustness: 200 } (armour resistance). */
  minimums?: Partial<Record<ArmourStat, number>>;
  /** Pieces that must be worn. */
  fixed?: Partial<Record<ArmourSlot, string>>;
  /** Pieces never to use. */
  exclude?: string[];
  /** Skip pieces with any negative effect (e.g. Divine Bird Helm's focus loss). Default false. */
  excludeNegativeEffects?: boolean;
  /** Skip pieces the ladder bans (default true). */
  ladderLegal?: boolean;
  /** How many sets to return (default 5, max 25). */
  top?: number;
}

export interface ArmourResult extends SetStats {
  score: number;
  /** Room left under the tightest loadout's limit. */
  spare: number;
  /** Equip load % in every loadout (engine-checked). */
  loadoutPercents: { label: string; percent: number; roll: string }[];
  poiseWithTalismans: number;
}

export interface FindArmourResult {
  rankedBy: string;
  limits: { label: string; armourLimit: number }[];
  armourLimit: number;
  candidates: Record<ArmourSlot, number>;
  combinationsChecked: number;
  /** True if the search hit its work cap; results are the best found so far. */
  truncated: boolean;
  results: ArmourResult[];
  notes: string[];
  renamed: string[];
  meta: ResultMeta;
}

const MAX_COMBINATIONS = 20_000_000;

/** Ladder-banned pieces (e.g. Briar, Royal Remains) — decided by the ruleset check, one piece at a time. */
function illegalPieces(data: GameData, ruleset: LadderRuleset, build: Build): Set<string> {
  const out = new Set<string>();
  const bare: Build = { ...build, armour: {}, talismans: [], buffs: [], tears: [] };
  // Only violations that name the piece count: build-wide ones (e.g. light load on a bare build) say nothing about the piece.
  for (const p of data.armour.values()) {
    const f = prepareFighter(data, { ...bare, armour: { [p.slot]: p.name } }, { scenario: "duel-start" });
    if (checkLegality(ruleset, { data, fighter: f }).violations.some((v) => v.detail.includes(p.name))) out.add(p.name);
  }
  return out;
}

const loadEffects = (p: ArmourPiece) => ({
  end: p.effects.filter((e) => e.attribute === "Endurance" && e.model === "additive" && !e.conditions?.length).reduce((a, e) => a + pvpValue(e), 0),
  mult: p.effects.filter((e) => e.attribute === "Maximum Equip Load" && e.model === "multiplicative" && !e.conditions?.length).reduce((a, e) => a * pvpValue(e), 1),
});

export function findArmour(data: GameData, ruleset: LadderRuleset, input: Build, opts: FindArmourOptions): FindArmourResult {
  const { build, renamed } = normaliseBuild(data, input);
  const roll = opts.roll ?? "Medium";
  if (!(roll in ROLL_LIMIT_PCT)) throw new EngineError(`Roll must be Light, Medium or Heavy (got ${roll}).`, "invalid-option");
  if (!opts.rankBy?.length) throw new EngineError(`rankBy needs at least one stat: ${ARMOUR_STATS.join(", ")}.`, "invalid-option");
  const top = Math.min(Math.max(opts.top ?? 5, 1), 25);
  const ranks = opts.rankBy.map((r, i) => {
    const x = typeof r === "string" ? { stat: r } : r;
    if (!ARMOUR_STATS.includes(x.stat)) throw new EngineError(`Unknown stat "${x.stat}". Use: ${ARMOUR_STATS.join(", ")}.`, "invalid-option");
    // Positive weights keep the ranking monotone, which the piece pruning and early cut-offs rely on.
    if (x.weight !== undefined && !(x.weight > 0)) throw new EngineError(`Weight for ${x.stat} must be above 0 (got ${x.weight}).`, "invalid-option");
    return { stat: x.stat, weight: x.weight ?? Math.max(1 - 0.1 * i, 0.1) };
  });
  const minimums = Object.entries(opts.minimums ?? {}) as [ArmourStat, number][];
  for (const [k] of minimums) if (!ARMOUR_STATS.includes(k)) throw new EngineError(`Unknown minimum "${k}". Use: ${ARMOUR_STATS.join(", ")}.`, "invalid-option");
  const minPoise = Math.max(opts.minPoise ?? 0, opts.minimums?.poise ?? 0);

  // ---- weight limit per loadout, as a function of armour's own load effects (endurance / max load) ----
  const list: (Loadout | undefined)[] = opts.loadouts?.length ? opts.loadouts : [undefined];
  const pct = ROLL_LIMIT_PCT[roll] / 100;
  const bare = list.map((l, i) => {
    const f = loadoutFighter(data, { ...build, armour: {} }, l, renamed);
    return { label: loadoutLabel(l, i), f, talismanMult: f.equipLoad.max / baseMaxEquipLoad(data, f.stats), other: f.equipLoad.weight };
  });
  const limitCache = new Map<string, number>();
  const limitFor = (end: number, mult: number) => {
    const key = `${end}|${mult}`;
    let v = limitCache.get(key);
    if (v === undefined) {
      v = Math.min(...bare.map((b) => pct * baseMaxEquipLoad(data, { ...b.f.stats, end: Math.min(99, b.f.stats.end + end) }) * b.talismanMult * mult - b.other));
      limitCache.set(key, v);
    }
    return v;
  };
  const baseLimit = limitFor(0, 1);

  // ---- candidate pieces ----
  const excluded = new Set((opts.exclude ?? []).map((n) => {
    const x = resolveName(data, "armour", n);
    if (x.renamed) renamed.push(x.renamed);
    return x.name;
  }));
  const banned = opts.ladderLegal === false ? new Set<string>() : illegalPieces(data, ruleset, build);
  const notes: string[] = [];
  const cands = {} as Record<ArmourSlot, ArmourPiece[]>;
  for (const slot of SLOTS) {
    const fixedName = opts.fixed?.[slot];
    if (fixedName) {
      const x = resolveName(data, "armour", fixedName, slot);
      if (x.renamed) renamed.push(x.renamed);
      cands[slot] = [data.armour.get(x.name)!];
      if (banned.has(x.name)) notes.push(`${x.name} is banned on the ladder but was fixed, so it's used.`);
      continue;
    }
    cands[slot] = [...data.armour.values()].filter((p) => p.slot === slot && !excluded.has(p.name) && !banned.has(p.name) && !(opts.excludeNegativeEffects && p.effects.some((e) => e.type === "negative")));
  }
  if (banned.size) notes.push(`Ladder-banned pieces skipped: ${[...banned].filter((n) => !Object.values(opts.fixed ?? {}).includes(n)).length}.`);

  // ---- per-piece contribution in additive form: negation as −ln(cut) (sums over pieces), resistance/poise as is ----
  const dims: ArmourStat[] = [...new Set([...ranks.map((r) => r.stat), ...minimums.map(([k]) => k), "poise" as ArmourStat])];
  const contrib = (p: ArmourPiece, k: ArmourStat) => (k === "poise" ? p.poise : isNegation(k) ? -Math.log(p.cutRate[k]) : resistanceOf(p, k));
  type Cand = { p: ArmourPiece; w: number; v: number[]; end: number; mult: number };
  const prepared = {} as Record<ArmourSlot, Cand[]>;
  for (const slot of SLOTS) {
    const all: Cand[] = cands[slot].map((p) => ({ p, w: p.weight, v: dims.map((k) => contrib(p, k)), ...loadEffects(p) }));
    // Drop a piece only when at least `top` other pieces beat (or tie) it on weight and every dimension: swapping any of them in
    // gives `top` sets at least as good, so the piece can't be in the top results. Pieces that change equip load are always kept.
    const beats = (b: Cand, a: Cand) => b !== a && b.end === 0 && b.mult === 1 && b.w <= a.w && b.v.every((x, i) => x >= a.v[i]!) && (b.w < a.w || b.v.some((x, i) => x > a.v[i]!) || b.p.name < a.p.name);
    const kept = all.filter((a) => a.end !== 0 || a.mult !== 1 || all.filter((b) => beats(b, a)).length < top);
    prepared[slot] = kept.sort((a, b) => a.w - b.w);
  }
  const candidates = Object.fromEntries(SLOTS.map((s) => [s, prepared[s].length])) as Record<ArmourSlot, number>;
  if (SLOTS.some((s) => !prepared[s].length)) throw new EngineError(`No ${SLOTS.find((s) => !prepared[s].length)} pieces left after the exclusions.`, "invalid-option");

  // Score of a full set from its additive totals.
  const toStat = (k: ArmourStat, total: number) => (isNegation(k) ? 100 * (1 - Math.exp(-total)) : total);
  const rankIdx = ranks.map((r) => ({ i: dims.indexOf(r.stat), f: r.weight * unitOf(r.stat), neg: isNegation(r.stat) }));
  const score = (tot: number[]) => rankIdx.reduce((a, r) => a + r.f * toStat(dims[r.i]!, tot[r.i]!), 0);
  const minIdx = minimums.map(([k, v]) => ({ i: dims.indexOf(k), need: isNegation(k) ? -Math.log(1 - v / 100) : v }));
  const poiseIdx = dims.indexOf("poise");

  // Best possible remaining contribution per dimension / lightest remaining weight, for slot order head → body → arms → legs.
  const order: ArmourSlot[] = ["body", "legs", "head", "arms"]; // heaviest slots first: weight cuts bite early
  const restMax = order.map((_, d) => dims.map((__, i) => order.slice(d).reduce((a, s) => a + Math.max(...prepared[s].map((c) => c.v[i]!)), 0)));
  const restMinW = order.map((_, d) => order.slice(d).reduce((a, s) => a + prepared[s][0]!.w, 0));
  const anyLoadEffects = SLOTS.some((s) => prepared[s].some((c) => c.end !== 0 || c.mult !== 1));
  const maxExtraLimit = anyLoadEffects ? limitFor(SLOTS.reduce((a, s) => a + Math.max(0, ...prepared[s].map((c) => c.end)), 0), SLOTS.reduce((a, s) => a * Math.max(1, ...prepared[s].map((c) => c.mult)), 1)) : baseLimit;

  const best: { s: number; w: number; pieces: Cand[]; limit: number }[] = [];
  let checked = 0;
  let truncated = false;
  const tot = dims.map(() => 0);
  const chosen: Cand[] = [];
  const walk = (d: number, w: number, end: number, mult: number) => {
    if (truncated) return;
    if (d === order.length) {
      if (++checked > MAX_COMBINATIONS) { truncated = true; return; }
      const limit = end === 0 && mult === 1 ? baseLimit : limitFor(end, mult);
      if (w >= limit - 1e-9) return;
      if (poiseIdx >= 0 && tot[poiseIdx]! < minPoise) return;
      if (minIdx.some((m) => tot[m.i]! < m.need - 1e-12)) return;
      const s = score(tot);
      if (best.length === top && (s < best[top - 1]!.s || (s === best[top - 1]!.s && w >= best[top - 1]!.w))) return;
      best.push({ s, w, pieces: [...chosen], limit });
      best.sort((a, b) => b.s - a.s || a.w - b.w);
      if (best.length > top) best.pop();
      return;
    }
    // Bounds for everything still to pick.
    if (w + restMinW[d]! >= maxExtraLimit - 1e-9) return;
    if (tot[poiseIdx]! + restMax[d]![poiseIdx]! < minPoise) return;
    if (minIdx.some((m) => tot[m.i]! + restMax[d]![m.i]! < m.need - 1e-12)) return;
    if (best.length === top && score(tot.map((t, i) => t + restMax[d]![i]!)) < best[top - 1]!.s) return;
    for (const c of prepared[order[d]!]) {
      if (w + c.w + (restMinW[d + 1] ?? 0) >= maxExtraLimit - 1e-9) break; // sorted by weight: the rest are heavier
      for (let i = 0; i < dims.length; i++) tot[i]! += c.v[i]!;
      chosen.push(c);
      walk(d + 1, w + c.w, end + c.end, mult * c.mult);
      chosen.pop();
      for (let i = 0; i < dims.length; i++) tot[i]! -= c.v[i]!;
    }
  };
  walk(0, 0, 0, 1);

  // Exact re-check of each result with full engine passes in every loadout.
  const results: ArmourResult[] = [];
  for (const b of best) {
    const pieces = SLOTS.map((s) => b.pieces.find((c) => c.p.slot === s)!.p);
    const armour = Object.fromEntries(pieces.map((p) => [p.slot, p.name])) as Build["armour"];
    const fs = list.map((l, i) => ({ label: loadoutLabel(l, i), f: loadoutFighter(data, { ...build, armour }, l) }));
    if (fs.some((x) => x.f.equipLoad.percent >= ROLL_LIMIT_PCT[roll])) { notes.push(`${pieces.map((p) => p.name).join(" / ")} failed the exact re-check and was dropped.`); continue; }
    results.push({
      ...setStats(pieces),
      score: Math.round(b.s * 100) / 100,
      spare: round2(b.limit - b.w),
      loadoutPercents: fs.map((x) => ({ label: x.label, percent: round2(x.f.equipLoad.percent), roll: x.f.equipLoad.roll })),
      poiseWithTalismans: Math.round(Math.min(...fs.map((x) => x.f.poise.total)) * 100) / 100,
    });
  }
  if (!results.length) notes.push("No set meets every condition. Try a lower minimum poise, fewer minimums, a lighter loadout or more endurance (load_planner).");
  if (anyLoadEffects) notes.push("Some candidate pieces change equip load (endurance or max load); their limits were computed per set.");
  const rankedBy = ranks.map((r) => `${r.stat} ×${r.weight}`).join(" + ") + " (1 point = 1% negation = 10 resistance or poise)";
  return {
    rankedBy,
    limits: bare.map((b) => ({ label: b.label, armourLimit: round2(pct * b.f.equipLoad.max - b.other) })),
    armourLimit: round2(baseLimit),
    candidates,
    combinationsChecked: Math.min(checked, MAX_COMBINATIONS),
    truncated,
    results,
    notes,
    renamed: [...new Set(renamed)],
    meta: resultMeta(data.patch, []),
  };
}

const setLine = (s: SetStats) => SLOTS.map((slot) => s.pieces.find((p) => p.slot === slot)?.name ?? "none").join(" / ");
const statsLine = (s: SetStats) =>
  `weight ${s.weight}, poise ${s.poise} | negation % ${NEGATION_STATS.map((k) => `${k} ${s.negationPct[k]}`).join(", ")} | armour resistances ${RESISTANCE_STATS.map((k) => `${k} ${s.resistances[k]}`).join(", ")}`;

export function renderFindArmour(r: FindArmourResult): string {
  const lines = [
    ...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []),
    `Armour must weigh under ${r.armourLimit} (${r.limits.map((l) => `${l.label}: ${l.armourLimit}`).join("; ")}).`,
    `Ranked by ${r.rankedBy}.`,
    ...r.results.flatMap((s, i) => [
      `${i + 1}. ${setLine(s)} — score ${s.score}, spare ${s.spare}`,
      `   ${statsLine(s)}`,
      ...(s.effects.length ? [`   effects: ${s.effects.join("; ")}`] : []),
    ]),
    ...(r.truncated ? ["Search stopped at its work limit; these are the best found. Narrow it with fixed pieces or minimums."] : []),
    ...r.notes,
  ];
  return [...lines, "", ...footer(r.meta)].join("\n");
}

// ---- compare_sets -------------------------------------------------------------------------------

export interface CompareSetsResult {
  baseline: "first" | "previous";
  sets: (SetStats & { label: string; delta: Record<string, number> | null; loadoutPercents?: { label: string; percent: number; roll: string }[] })[];
  renamed: string[];
  meta: ResultMeta;
}

/**
 * Side-by-side armour sets with each stat's gain/loss against the first set or against the set before it.
 * With a build, each set's equip load % in every loadout is added (and slots a set leaves out keep the build's piece).
 */
export function compareSets(
  data: GameData,
  sets: { label?: string; head?: string | null; body?: string | null; arms?: string | null; legs?: string | null }[],
  opts: { baseline?: "first" | "previous"; build?: Build; loadouts?: Loadout[] } = {},
): CompareSetsResult {
  if (sets.length < 1 || sets.length > 20) throw new EngineError("Give 1–20 armour sets.", "invalid-option");
  const renamed: string[] = [];
  const base = opts.build ? normaliseBuild(data, opts.build) : undefined;
  if (base) renamed.push(...base.renamed);
  const out = sets.map((s, i) => {
    const armour: Build["armour"] = {};
    for (const slot of SLOTS) {
      const n = s[slot] === undefined ? base?.build.armour[slot] : s[slot];
      if (!n) continue;
      const x = resolveName(data, "armour", n, slot);
      if (x.renamed) renamed.push(x.renamed);
      armour[slot] = x.name;
    }
    const st = setStats(SLOTS.flatMap((slot) => (armour[slot] ? [data.armour.get(armour[slot]!)!] : [])));
    const list: (Loadout | undefined)[] = opts.loadouts?.length ? opts.loadouts : [undefined];
    return {
      label: s.label ?? `set ${i + 1}`,
      ...st,
      ...(base && { loadoutPercents: list.map((l, j) => { const f = loadoutFighter(data, { ...base.build, armour }, l); return { label: loadoutLabel(l, j), percent: round2(f.equipLoad.percent), roll: f.equipLoad.roll }; }) }),
    };
  });
  const mode = opts.baseline ?? "first";
  return {
    baseline: mode,
    sets: out.map((s, i) => {
      const ref = i === 0 ? null : mode === "first" ? out[0]! : out[i - 1]!;
      return { ...s, delta: ref && Object.fromEntries((["weight", ...ARMOUR_STATS] as const).map((k) => [k, round2(k === "weight" ? s.weight - ref.weight : statValue(s, k) - statValue(ref, k))])) };
    }),
    renamed: [...new Set(renamed)],
    meta: resultMeta(data.patch, []),
  };
}

export function renderCompareSets(r: CompareSetsResult): string {
  const sign = (x: number) => (x > 0 ? `+${x}` : `${x}`);
  const lines = [...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []), `Gain/loss is against ${r.baseline === "first" ? "the first set" : "the set before"}.`];
  for (const s of r.sets) {
    lines.push(`${s.label}: ${setLine(s)}`, `   ${statsLine(s)}`);
    if (s.delta) lines.push(`   change: ${Object.entries(s.delta).filter(([, v]) => v !== 0).map(([k, v]) => `${k} ${sign(v)}`).join(", ") || "none"}`);
    if (s.loadoutPercents) lines.push(`   equip load: ${s.loadoutPercents.map((l) => `${l.label} ${l.percent}% (${l.roll})`).join("; ")}`);
    if (s.effects.length) lines.push(`   effects: ${s.effects.join("; ")}`);
  }
  return [...lines, "", ...footer(r.meta)].join("\n");
}
