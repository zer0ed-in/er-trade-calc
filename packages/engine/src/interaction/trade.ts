// Trade resolution (docs/04): who lands first, does it stagger the other before their hit, counter hits, HA/SA.
import { ASSUMPTIONS, type AssumptionId } from "../assumptions.ts";
import { KICK_NOT_SUPPORTED, resolveAttack, type AttackChoice, type ResolvedAttack } from "../attacks/attacks.ts";
import { resultMeta } from "../explain/explain.ts";
import type { GameData } from "../game-data.ts";
import type { HitSituation } from "../hit/hit.ts";
import { EngineError, NotSupportedError, type ResultMeta } from "../types.ts";
import { computeAttack, type AttackResult } from "../duel/attack-result.ts";
import type { Fighter } from "../duel/fighter.ts";
import { hitsToKill, type HitsToKill } from "../duel/htk.ts";

import { COUNTER_FRAMES_SPEFFECT, damageLevelOverridesAt } from "../effects/animation-effects.ts";
export { COUNTER_FRAMES_SPEFFECT };

export interface TradeOptions {
  /** B starts this many frames after A (negative = B first). Default 0. */
  offset?: number;
  /** Additive input delay per player, frames (A7: default 0, never multiplied). */
  inputDelayA?: number;
  inputDelayB?: number;
  /** Poise damage each player has already taken (default 0). */
  poiseTakenA?: number;
  poiseTakenB?: number;
  /** Seconds since that damage was taken; at ≥ the recovery time (30 s) poise is full again. Default 0. */
  secondsSinceHitA?: number;
  secondsSinceHitB?: number;
}

/** Seconds after the last hit until current poise refills: GameSystemCommonParam.baseToughnessRecoverTime × PlayerCommonParam.toughnessRecoverCorrection. */
export const poiseRecoverySeconds = (data: GameData): number =>
  data.raw.poiseRecovery.baseToughnessRecoverTime * data.raw.poiseRecovery.toughnessRecoverCorrection;

export interface PoiseStep { hit: number; atSecond: number; poiseBefore: number; poiseDamage: number; broke: boolean; poiseAfter: number }

/**
 * Current poise over a sequence of hits (display units). Damage chips poise; a hit breaks it when current poise − damage ≤ 0;
 * current poise refills to full once `recoverySeconds` pass without a hit; after a break it resets to full (A12).
 */
export function simulatePoise(maxPoise: number, hits: { poiseDamage: number; atSecond: number }[], recoverySeconds: number): { steps: PoiseStep[]; assumptions: AssumptionId[] } {
  const steps: PoiseStep[] = [];
  let current = maxPoise;
  let lastHit = -Infinity;
  let usedA12 = false;
  hits.forEach((h, i) => {
    if (h.atSecond - lastHit >= recoverySeconds) current = maxPoise;
    const before = current;
    const after = before - h.poiseDamage;
    const broke = after <= 0;
    if (broke && i < hits.length - 1) usedA12 = true;
    current = broke && ASSUMPTIONS.A12.choice.resetToFullAfterBreak ? maxPoise : after;
    lastHit = h.atSecond;
    steps.push({ hit: i + 1, atSecond: h.atSecond, poiseBefore: before, poiseDamage: h.poiseDamage, broke, poiseAfter: current });
  });
  return { steps, assumptions: usedA12 ? ["A12"] : [] };
}

export type PoiseState =
  | { kind: "normal"; poise: number }
  | { kind: "hyper-armour"; poise: number; damageMultiplier: number; formula: string; toughnessRow: number; assumption?: AssumptionId }
  | { kind: "super-armour" }
  | { kind: "unknown"; reason: string };

export interface SideTiming {
  /** First landed hit's data frame index (A2: planner shows +1). */
  startupFrame: number;
  inputDelay: number;
  offset: number;
  /** Global frame the first hit lands: startup + input delay + offset. */
  hitFrame: number;
}

export interface SideOutcome {
  label: string;
  attack: string;
  timing: SideTiming;
  landed: boolean;
  /** This side's poise state at the moment the other's first hit lands (if it does). */
  poiseWhenHit: PoiseState | null;
  /** Poise damage this side's first hit deals. */
  poiseDamageDealt: number;
  staggeredOther: boolean;
  counterHitOnOther: boolean;
  damage: AttackResult | null;
  hitsToKill: HitsToKill | null;
  /** Poise needed to tank each follow-up hit of this side's attack (hit 2, 3, …). */
  poiseToTankFollowUps: { hit: number; poiseNeeded: number }[];
}

export type Verdict =
  | { kind: "trade"; summary: string }
  | { kind: "no-trade"; winner: "A" | "B"; summary: string }
  | { kind: "unknown"; reason: string };

export interface TradeResult {
  verdict: Verdict;
  a: SideOutcome;
  b: SideOutcome;
  caveats: string[];
  meta: ResultMeta;
}

function validateFrames(name: string, v: number | undefined): number {
  const x = v ?? ASSUMPTIONS.A7.choice.defaultFrames;
  if (!Number.isInteger(x)) throw new EngineError(`${name} must be a whole number of frames (got ${v}).`, "invalid-option");
  return x;
}

/**
 * Poise state of `fighter` at its own animation frame `frame` of `attack` (frame < 0 = not started yet: plain poise).
 * Hyper armour comes from the ToughnessParam row the animation's HA window names (game data):
 *   max     = (armour poise × proCorrectionRate + weapon toughness × correctionRate) × poise multipliers
 *   current = max(max − taken, minToughness floor)   — current poise is raised to the floor at window start
 *   incoming poise damage × pvpToughnessDamageRate, HP damage × pvpHpDamageRate.
 * Weapon toughness = toughnessCorrectRate × 1000 and floor = minToughness × 10 (display units, as the planner converts them).
 */
export function poiseAtFrame(data: GameData, fighter: Fighter, attack: ResolvedAttack, frame: number, poiseTaken: number): PoiseState {
  const plain: PoiseState = { kind: "normal", poise: fighter.poise.total - poiseTaken };
  if (frame < 0) return plain;
  const anim = data.animations.get(attack.entry.filename);
  if (!anim) return { kind: "unknown", reason: `no animation data for ${attack.entry.filename}` };
  const window = anim.hyperArmour.find((w) => frame >= w.range[0] && frame <= w.range[1]);
  if (!window) return plain;
  if (window.super) return { kind: "super-armour" };
  const row = window.id === undefined ? undefined : data.raw.toughness[String(window.id)];
  if (!row) {
    return { kind: "unknown", reason: new NotSupportedError(`Hyper armour of ${attack.name}`, `its window at frames ${window.range.join("–")} names no ToughnessParam row${window.id === undefined ? "" : ` (${window.id} missing)`}`, "animation data").line };
  }
  const weapon = data.weaponMeta.get(attack.slot.weapon);
  if (!weapon) throw new EngineError(`No weapon data for ${attack.slot.weapon}`, "missing-data");
  const weaponToughness = weapon.toughnessCorrectRate * 1000 * row.correctionRate;
  const max = (fighter.poise.armour * row.proCorrectionRate + weaponToughness) * fighter.poise.multiplier;
  // A13: without isNonEffectiveCorrectionForMin the floor is scaled by the weapon-toughness factor.
  const floor = row.isNonEffectiveCorrectionForMin ? row.minToughness * 10 : row.minToughness * 10 * weapon.toughnessCorrectRate * row.correctionRate;
  const current = Math.max(max - poiseTaken, floor);
  const floorDecides = floor > max - poiseTaken;
  return {
    kind: "hyper-armour",
    poise: current / row.pvpToughnessDamageRate,
    damageMultiplier: row.pvpHpDamageRate,
    toughnessRow: window.id!,
    ...(floorDecides && !row.isNonEffectiveCorrectionForMin && { assumption: "A13" as const }),
    formula: `max((${fighter.poise.armour} × ${row.proCorrectionRate} + ${round2(weaponToughness)}) × ${fighter.poise.multiplier}${poiseTaken ? ` − ${poiseTaken} taken` : ""}, floor ${round2(floor)}) / ${row.pvpToughnessDamageRate} (ToughnessParam ${window.id})`,
  };
}
const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * docs/09 Q22: a side hit inside a damage-level override (SpEffect dmgLv_*) may react differently from what the verdict assumes.
 * Its meaning isn't in our data, so the trade names it instead of changing the result.
 */
function damageLevelCaveat(data: GameData, side: "A" | "B", atk: ResolvedAttack, frame: number, hitLands: boolean): string[] {
  if (!hitLands) return [];
  return damageLevelOverridesAt(data, atk.entry.filename, frame).map((o) =>
    `${side} is inside a damage-level override (SpEffect ${o.id}, frames ${o.range.join("–")} of ${atk.name}) when hit: it changes how ${side} reacts to some hit sizes, which isn't modelled; the stagger verdict uses poise only (docs/09 Q22).`);
}

export function inCounterWindow(data: GameData, attack: ResolvedAttack, frame: number): boolean {
  if (frame < 0) return false;
  const anim = data.animations.get(attack.entry.filename);
  return !!anim?.spEffects.some((s) => s.id === COUNTER_FRAMES_SPEFFECT && frame >= s.range[0] && frame <= s.range[1]);
}

/** Stagger at ≥ (planner: 110 breaks 110, survives at 111). */
export const breaksPoise = (poiseDamage: number, state: PoiseState): boolean | null =>
  state.kind === "super-armour" ? false : state.kind === "unknown" ? null : poiseDamage >= state.poise;

export function poiseToTankFollowUps(attack: ResolvedAttack): { hit: number; poiseNeeded: number }[] {
  const out: { hit: number; poiseNeeded: number }[] = [];
  // To tank hit k you must stay standing after hits 1..k: poise > Σ poise damage (stagger at ≥).
  let cumulative = 0;
  attack.hits.forEach((h, i) => {
    cumulative += h.poiseDamage;
    if (i > 0) out.push({ hit: h.index, poiseNeeded: Math.floor(cumulative) + 1 });
  });
  return out;
}

export function computeTrade(data: GameData, a: Fighter, b: Fighter, choiceA: AttackChoice, choiceB: AttackChoice, opts: TradeOptions = {}): TradeResult {
  const atkA = resolveAttack(data, a.build, choiceA);
  const atkB = resolveAttack(data, b.build, choiceB);
  if (!atkA.hits.length || !atkB.hits.length) throw new EngineError("Each attack needs at least one landed hit.", "invalid-hits");
  // A verdict needs both sides' timing; Kick's active frames aren't in the data.
  if ([...atkA.hits, ...atkB.hits].some((h) => h.timingUnknown)) throw new NotSupportedError(...KICK_NOT_SUPPORTED);
  const offset = validateFrames("offset", opts.offset);
  const delayA = validateFrames("input delay A", opts.inputDelayA);
  const delayB = validateFrames("input delay B", opts.inputDelayB);
  const recovery = poiseRecoverySeconds(data);
  const sinceA = opts.secondsSinceHitA ?? 0;
  const sinceB = opts.secondsSinceHitB ?? 0;
  if ((opts.poiseTakenA ?? 0) < 0 || (opts.poiseTakenB ?? 0) < 0) throw new EngineError("Poise taken can't be negative.", "invalid-option");
  if (sinceA < 0 || sinceB < 0) throw new EngineError("Seconds since the last hit can't be negative.", "invalid-option");
  // Poise refills to full once the recovery time passes without a hit.
  const takenA = sinceA >= recovery ? 0 : opts.poiseTakenA ?? 0;
  const takenB = sinceB >= recovery ? 0 : opts.poiseTakenB ?? 0;

  // A7: input delay is additive frames only. The B side's animation starts at offset + delayB.
  const startA = delayA;
  const startB = offset + delayB;
  const tA = atkA.hits[0]!.startup + startA;
  const tB = atkB.hits[0]!.startup + startB;
  const timing = (atk: ResolvedAttack, delay: number, off: number, t: number): SideTiming => ({ startupFrame: atk.hits[0]!.startup, inputDelay: delay, offset: off, hitFrame: t });

  // State of each side when the other's first hit lands (frames are already speed-adjusted, A1).
  const bFrameWhenAHits = tA - startB;
  const aFrameWhenBHits = tB - startA;
  const bPoise = poiseAtFrame(data, b, atkB, bFrameWhenAHits, takenB);
  const aPoise = poiseAtFrame(data, a, atkA, aFrameWhenBHits, takenA);
  const aStaggersB = breaksPoise(atkA.hits[0]!.poiseDamage, bPoise);
  const bStaggersA = breaksPoise(atkB.hits[0]!.poiseDamage, aPoise);

  let verdict: Verdict;
  let aLands = true;
  let bLands = true;
  if (tA < tB) {
    if (aStaggersB === null) verdict = { kind: "unknown", reason: (bPoise as { reason: string }).reason };
    else if (aStaggersB) { bLands = false; verdict = { kind: "no-trade", winner: "A", summary: `A hits first (frame ${tA} vs ${tB}) and breaks B's poise before B's hit — no trade, A wins.` }; }
    else verdict = { kind: "trade", summary: `A hits first (frame ${tA} vs ${tB}) but doesn't stagger B — both land.` };
  } else if (tB < tA) {
    if (bStaggersA === null) verdict = { kind: "unknown", reason: (aPoise as { reason: string }).reason };
    else if (bStaggersA) { aLands = false; verdict = { kind: "no-trade", winner: "B", summary: `B hits first (frame ${tB} vs ${tA}) and breaks A's poise before A's hit — no trade, B wins.` }; }
    else verdict = { kind: "trade", summary: `B hits first (frame ${tB} vs ${tA}) but doesn't stagger A — both land.` };
  } else verdict = { kind: "trade", summary: `Both hit on frame ${tA} — simultaneous trade.` };

  const counterOnB = inCounterWindow(data, atkB, bFrameWhenAHits);
  const counterOnA = inCounterWindow(data, atkA, aFrameWhenBHits);
  // Like the counter-hit and hyper-armour checks, the defender's animation state is read at the first hit's landing frame.
  const situation = (atk: Fighter, def: Fighter, counter: boolean, defState: PoiseState, defAttack: ResolvedAttack, defFrame: number): HitSituation => ({
    attackerHpFraction: atk.startHpFraction,
    defenderHpFraction: def.startHpFraction,
    counterHit: counter,
    defenderDamageMultiplier: defState.kind === "hyper-armour" ? defState.damageMultiplier : 1,
    defenderAnimation: { filename: defAttack.entry.filename, frame: defFrame, who: `${defAttack.slot.weapon} ${defAttack.name}` },
  });
  const used = new Set<AssumptionId>();
  for (const st of [aPoise, bPoise]) if (st.kind === "hyper-armour" && st.assumption) used.add(st.assumption);
  const dmgA = aLands ? computeAttack(data, a, atkA, b, situation(a, b, counterOnB, bPoise, atkB, bFrameWhenAHits)) : null;
  const dmgB = bLands ? computeAttack(data, b, atkB, a, situation(b, a, counterOnA, aPoise, atkA, aFrameWhenBHits)) : null;
  dmgA?.assumptionsUsed.forEach((x) => used.add(x));
  dmgB?.assumptionsUsed.forEach((x) => used.add(x));
  const htkA = hitsToKill(data, a, atkA, b);
  const htkB = hitsToKill(data, b, atkB, a);
  htkA.assumptionsUsed.forEach((x) => used.add(x));
  htkB.assumptionsUsed.forEach((x) => used.add(x));

  if (verdict.kind === "trade" && (dmgA?.total === null || dmgB?.total === null)) {
    verdict = { ...verdict, summary: `${verdict.summary} (some hit damage is unknown — see hits)` };
  }

  const side = (f: Fighter, atk: ResolvedAttack, t: SideTiming, landed: boolean, poiseWhenHit: PoiseState | null, staggeredOther: boolean, counter: boolean, dmg: AttackResult | null, htk: HitsToKill): SideOutcome => ({
    label: f.label, attack: atk.pairedWith ? `${atk.name} (power stance: ${atk.pairedWith})` : atk.name, timing: t, landed, poiseWhenHit, poiseDamageDealt: atk.hits[0]!.poiseDamage, staggeredOther, counterHitOnOther: counter && landed,
    damage: dmg, hitsToKill: htk, poiseToTankFollowUps: poiseToTankFollowUps(atk),
  });

  return {
    verdict,
    a: side(a, atkA, timing(atkA, delayA, 0, tA), aLands, bLands ? aPoise : null, aStaggersB === true && tA < tB, counterOnB, dmgA, htkA),
    b: side(b, atkB, timing(atkB, delayB, offset, tB), bLands, aLands ? bPoise : null, bStaggersA === true && tB < tA, counterOnA, dmgB, htkB),
    caveats: [
      "Same-frame start unless an offset is given; no latency; no distance or reach.",
      `Poise assumed fresh unless poise-taken is given (A: ${takenA}, B: ${takenB}); poise refills to full ${recovery} s after the last hit.`,
      "Only each side's first landed hit decides the verdict; later hits of a multi-hit attack are assumed to land.",
      ...damageLevelCaveat(data, "A", atkA, aFrameWhenBHits, bLands),
      ...damageLevelCaveat(data, "B", atkB, bFrameWhenAHits, aLands),
    ],
    meta: resultMeta(data.patch, used),
  };
}
