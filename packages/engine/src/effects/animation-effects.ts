// Effects an attack animation switches on for a range of its frames (FDE animation events → SpEffectParam rows from
// regulation.bin 1.17.3). Read per hit, from the side whose animation it is:
//   attacker's own animation at the hit's frame → *AttackPowerRate (before defence), atkPlayerDmgCorrectRate (final damage)
//   defender's animation at the frame the hit lands (trades only) → defPlayerDmgCorrectRate (final damage), e.g. Rakshasa ×1.25
// Which frames count and where the rates go is A16. The counter-hit window (#45) is A4's and is skipped here.
// Fields are read by name for every effect, never by effect id, so any weapon's animation effect is covered.
import { ASSUMPTIONS } from "../assumptions.ts";
import type { GameData } from "../game-data.ts";
import { DAMAGE_TYPES, EngineError, type DamageType, type PerType } from "../types.ts";
import type { IgnoredEffect } from "./effects.ts";

export const COUNTER_FRAMES_SPEFFECT = 45; // SpEffect #45 "[HKS] Counter Frames" (A4)

// SpEffectParam names damage types physics/magic/fire/thunder/dark; the engine's are physical/magic/fire/lightning/holy.
const PARAM_TYPE: Record<DamageType, { prefix: string; suffix: string }> = {
  physical: { prefix: "physics", suffix: "Physics" },
  magic: { prefix: "magic", suffix: "Magic" },
  fire: { prefix: "fire", suffix: "Fire" },
  lightning: { prefix: "thunder", suffix: "Thunder" },
  holy: { prefix: "dark", suffix: "Dark" },
};

type Side = "attacker" | "defender";

/** Fields each side applies (rates, default 1). */
const A16 = ASSUMPTIONS.A16.choice;
const MODELLED: Record<Side, { field: (t: DamageType) => string; label: string; stage: "attack-value" | "final-damage" }[]> = {
  attacker: [
    { field: (t) => `${PARAM_TYPE[t].prefix}AttackPowerRate`, label: "attack power", stage: A16.attackPowerRates },
    { field: (t) => `atkPlayerDmgCorrectRate_${PARAM_TYPE[t].suffix}`, label: "damage dealt to players", stage: A16.playerDamageRates },
  ],
  defender: [{ field: (t) => `defPlayerDmgCorrectRate_${PARAM_TYPE[t].suffix}`, label: "damage taken from players", stage: A16.playerDamageRates }],
};

/** Damage fields not modelled for this side: reported as not applied when an effect sets them. */
const UNMODELLED: Record<Side, { field: string; neutral: number }[]> = {
  attacker: [
    ...DAMAGE_TYPES.map((t) => ({ field: `${PARAM_TYPE[t].prefix}AttackPower`, neutral: 0 })),
    ...DAMAGE_TYPES.map((t) => ({ field: `${PARAM_TYPE[t].prefix}AttackRate`, neutral: 1 })),
  ],
  defender: ["slash", "blow", "thrust", "neutral", "magic", "fire", "thunder", "dark"].map((p) => ({ field: `${p}DamageCutRate`, neutral: 1 })),
};

export interface AnimationEffectLine {
  source: string;
  attribute: string;
  value: number;
  cite: string;
}

export interface AnimationEffects {
  /** Attacker only: × attack value before defence. */
  attackValueRate: PerType;
  /** × the hit's final damage (attacker's dealt rate or defender's taken rate). */
  finalDamageRate: PerType;
  applied: AnimationEffectLine[];
  ignored: IgnoredEffect[];
  /** True when any effect was applied or skipped under A16. */
  usedA16: boolean;
}

const ones = (): PerType => ({ physical: 1, magic: 1, fire: 1, lightning: 1, holy: 1 });
const num = (row: Record<string, unknown>, field: string, fallback: number) => (typeof row[field] === "number" ? (row[field] as number) : fallback);
// Rows store f32 values (1.25 is exact; 0.85 is 0.8500000238…). Rounding to 4 places keeps the game's intended rate.
const rate = (x: number) => Math.round(x * 10000) / 10000;

/**
 * Animation effects for one side at one frame of its own animation `filename` (data frame index, as hit startups and trade
 * frames use). `who` names the move for result lines, e.g. "Rakshasa's Great Katana 2h R1 1".
 */
export function animationEffectsAt(data: GameData, filename: string, frame: number, side: Side, who: string): AnimationEffects {
  const out: AnimationEffects = { attackValueRate: ones(), finalDamageRate: ones(), applied: [], ignored: [], usedA16: false };
  const anim = data.animations.get(filename);
  if (!anim || frame < 0) return out;
  // The alternative (effect still on for effectEndurance after its event) needs the animation frame rate, which we haven't confirmed.
  if (A16.activeDuring !== "event-frames-only") throw new EngineError("A16: only the event-frames rule is implemented.", "not-implemented");
  for (const event of anim.spEffects) {
    if (event.id === COUNTER_FRAMES_SPEFFECT) continue;
    const row = data.spEffect(event.id);
    if (!row) continue; // the game has no row for it either (build-data note): no effect
    const [first, last] = event.range;
    const inEvent = frame >= first && frame <= last;
    const endurance = num(row, "effectEndurance", 0);
    const mayLinger = frame > last && endurance > 0;
    if (!inEvent && !mayLinger) continue;
    const source = `${who} (SpEffect ${event.id}, frames ${first}–${last})`;

    const modelled = MODELLED[side].filter((m) => DAMAGE_TYPES.some((t) => num(row, m.field(t), 1) !== 1));
    const unmodelled = UNMODELLED[side].filter((u) => num(row, u.field, u.neutral) !== u.neutral);
    if (!modelled.length && !unmodelled.length) continue;
    out.usedA16 = true;

    if (!inEvent) {
      for (const m of modelled) {
        out.ignored.push({ source, attribute: m.label, reason: `the effect lasts ${rate(endurance)} s after its event, so it may still be on at frame ${frame}; that isn't modelled (A16)` });
      }
      for (const u of unmodelled) out.ignored.push({ source, attribute: u.field, reason: `lasts ${rate(endurance)} s after its event; not modelled (A16)` });
      continue;
    }
    for (const m of modelled) {
      const target = m.stage === "attack-value" ? out.attackValueRate : out.finalDamageRate;
      const values = DAMAGE_TYPES.map((t) => rate(num(row, m.field(t), 1)));
      DAMAGE_TYPES.forEach((t, i) => { target[t] *= values[i]!; });
      const same = values.every((v) => v === values[0]);
      const value = same ? values[0]! : values.find((v) => v !== 1)!;
      const types = same ? "" : ` (${DAMAGE_TYPES.filter((_, i) => values[i] !== 1).join(", ")})`;
      out.applied.push({ source, attribute: `${m.label}${types} ×`, value, cite: `A16 (SpEffectParam ${event.id}, ${m.field("physical").replace(/(Physics|physics)/, "*")})` });
    }
    for (const u of unmodelled) out.ignored.push({ source, attribute: u.field, reason: `${u.field} ${num(row, u.field, u.neutral)} is not modelled for animation effects yet` });
  }
  return out;
}

/**
 * Damage-level overrides (SpEffectParam dmgLv_*: "type that replaces damage level N") the animation has on at `frame`, e.g.
 * 6360 on Blade of Death, 6361 on Scythe charged R2s. They change how the character reacts to a hit, outside any hyper-armour
 * window. The replacement types' meanings (enum ATKPARAM_REP_DMGTYPE) aren't in our paramdefs, so trades only name them (docs/09 Q22).
 */
export function damageLevelOverridesAt(data: GameData, filename: string, frame: number): { id: number; range: [number, number] }[] {
  const anim = data.animations.get(filename);
  if (!anim || frame < 0) return [];
  return anim.spEffects
    .filter((e) => frame >= e.range[0] && frame <= e.range[1])
    .filter((e) => Object.entries(data.spEffect(e.id) ?? {}).some(([k, v]) => k.startsWith("dmgLv_") && v !== 0))
    .map((e) => ({ id: e.id, range: e.range }));
}
