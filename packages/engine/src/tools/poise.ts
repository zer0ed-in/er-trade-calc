// poise_check: does the defender's poise survive an attack (or a string of attacks), and how much poise tanks it all.
// Poise damage per hit is the engine's (regulation formula, PvP rate). Hits in the list are treated as back-to-back: poise does not
// refill between them (refill takes poiseRecoverySeconds without a hit). After a break poise resets to full (A12).
import { resolveAttack, type AttackChoice } from "../attacks/attacks.ts";
import { pvpValue } from "../effects/effects.ts";
import { footer, resultMeta } from "../explain/explain.ts";
import type { GameData } from "../game-data.ts";
import { poiseRecoverySeconds, simulatePoise } from "../interaction/trade.ts";
import type { AssumptionId } from "../assumptions.ts";
import type { Build, ResultMeta } from "../types.ts";
import { loadoutFighter, type Loadout } from "./loadout.ts";
import { normaliseBuild } from "./names.ts";

export interface PoiseCheckResult {
  defender: { poise: number; armourPoise: number; multiplier: number; multiplierSources: string[] };
  hits: { attack: string; hit: number; poiseDamage: number; cumulative: number; poiseLeft: number; broke: boolean }[];
  /** First hit (1-based across the whole list) that staggers, or null if the defender tanks everything. */
  staggeredAtHit: number | null;
  totalPoiseDamage: number;
  /** Poise needed to tank every hit (stagger happens at ≥, so total + 1, rounded down first). */
  poiseNeeded: number;
  /** Armour poise needed for that, with the defender's current multipliers and with Bull-Goat's Talisman added. */
  armourPoiseNeeded: number;
  armourPoiseNeededWithBullGoat: number | null;
  recoverySeconds: number;
  renamed: string[];
  meta: ResultMeta;
}

export function poiseCheck(data: GameData, attackerIn: Build, attacks: AttackChoice[], defenderIn: Build, opts: { defenderLoadout?: Loadout } = {}): PoiseCheckResult {
  const a = normaliseBuild(data, attackerIn);
  const d = normaliseBuild(data, defenderIn);
  const renamed = [...a.renamed, ...d.renamed];
  if (!attacks.length) throw new Error("poiseCheck needs at least one attack");
  const def = loadoutFighter(data, d.build, opts.defenderLoadout, renamed);
  const list = attacks.flatMap((c) => resolveAttack(data, a.build, c).hits.map((h) => ({ attack: c.attack, h })));
  const sim = simulatePoise(def.poise.total, list.map((x) => ({ poiseDamage: x.h.poiseDamage, atSecond: 0 })), poiseRecoverySeconds(data));
  let cumulative = 0;
  const hits = list.map((x, i) => {
    cumulative += x.h.poiseDamage;
    const s = sim.steps[i]!;
    return { attack: x.attack, hit: x.h.index, poiseDamage: r2(x.h.poiseDamage), cumulative: r2(cumulative), poiseLeft: r2(Math.max(0, s.poiseBefore - s.poiseDamage)), broke: s.broke };
  });
  const firstBreak = sim.steps.findIndex((s) => s.broke);
  const needed = Math.floor(cumulative) + 1;
  const bullGoat = data.talismans.get("Bull-Goat's Talisman")?.effects.find((e) => e.attribute === "Poise" && e.model === "multiplicative");
  const hasBullGoat = def.poise.sources.includes("Bull-Goat's Talisman");
  const multWithBullGoat = bullGoat ? (hasBullGoat ? def.poise.multiplier : def.poise.multiplier * pvpValue(bullGoat)) : null;
  // Only the hits up to the first break run before A12 matters (a reset after a break).
  const assumptions: AssumptionId[] = firstBreak >= 0 && firstBreak < list.length - 1 ? sim.assumptions : [];
  return {
    defender: { poise: r2(def.poise.total), armourPoise: def.poise.armour, multiplier: def.poise.multiplier, multiplierSources: def.poise.sources },
    hits,
    staggeredAtHit: firstBreak >= 0 ? firstBreak + 1 : null,
    totalPoiseDamage: r2(cumulative),
    poiseNeeded: needed,
    armourPoiseNeeded: Math.ceil(needed / def.poise.multiplier),
    armourPoiseNeededWithBullGoat: multWithBullGoat ? Math.ceil(needed / multWithBullGoat) : null,
    recoverySeconds: poiseRecoverySeconds(data),
    renamed: [...new Set(renamed)],
    meta: resultMeta(data.patch, assumptions),
  };
}

const r2 = (x: number) => Math.round(x * 100) / 100;

export function renderPoiseCheck(r: PoiseCheckResult): string {
  const d = r.defender;
  const lines = [
    ...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []),
    `Defender poise ${d.poise}${d.multiplier !== 1 ? ` (armour ${d.armourPoise} × ${r2(d.multiplier)} from ${d.multiplierSources.join(", ")})` : ""}.`,
    ...r.hits.map((h, i) => `  ${i + 1}. ${h.attack} hit ${h.hit}: ${h.poiseDamage} poise damage (total ${h.cumulative}) → ${h.broke ? "STAGGERED" : `${h.poiseLeft} left`}`),
    r.staggeredAtHit === null ? "Tanks every hit." : `Staggered at hit ${r.staggeredAtHit}.`,
    `To tank all ${r.hits.length} hit(s): ${r.poiseNeeded} poise — armour poise ${r.armourPoiseNeeded} with current talismans${r.armourPoiseNeededWithBullGoat !== null ? `, ${r.armourPoiseNeededWithBullGoat} with Bull-Goat's Talisman` : ""}.`,
    `Hits are treated as back-to-back; poise refills after ${r.recoverySeconds} s without being hit.`,
  ];
  return [...lines, "", ...footer(r.meta)].join("\n");
}
