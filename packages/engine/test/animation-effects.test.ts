// A16: effects an attack animation switches on (SpEffectParam rows from regulation.bin 1.17.3, frames from FDE animation events).
// Expected rates are the rows' own values (5665200 defPlayerDmgCorrectRate 1.25, 436 *AttackPowerRate 0.96,
// 20000980 atkPlayerDmgCorrectRate_Dark 1.15); frames are the events' listed ranges.
import { describe, expect, it } from "vitest";
import { animationEffectsAt, computeHit, computeTrade, damageLevelOverridesAt, explainHit, NEUTRAL_SITUATION, prepareFighter, resolveAttack, type Build, type Stats } from "@ertc/engine";
import { data } from "./data.ts";

const armour = { head: "Verdigris Helm", body: "Verdigris Armor", arms: "Verdigris Gauntlets", legs: "Verdigris Greaves" };
const stats = (s: Partial<Stats>): Stats => ({ vig: 60, mnd: 8, end: 40, str: 15, dex: 13, int: 7, fth: 8, arc: 9, ...s });
const build = (s: Partial<Stats>, weapon: string, infusion: string, upgrade: number): Build =>
  ({ class: "Heavy Knight", stats: stats(s), rightHand: [{ weapon, infusion, upgrade }], armour, talismans: [], buffs: [] });
const rakshasa = build({ str: 15, dex: 60 }, "Rakshasa's Great Katana", "Standard", 10);
const kgs = build({ str: 60, dex: 13 }, "Knight's Greatsword", "Heavy", 25);
const base = { scenario: "base" as const };
const R = prepareFighter(data, rakshasa, base, "rakshasa");
const K = prepareFighter(data, kgs, base, "kgs");
const r1 = { attack: "2h R1 1" };
const RAKSHASA_2H_R1 = "a953_032000"; // event for SpEffect 5665200 on frames 9–32

const unfloored = (h: { types: { damage: number }[] }) => h.types.reduce((a, t) => a + t.damage, 0);
const kgsHitOnRakshasa = (frame?: number) => {
  const atk = resolveAttack(data, kgs, r1);
  return computeHit(data, K, atk, atk.hits[0]!, R, {
    ...NEUTRAL_SITUATION,
    ...(frame !== undefined && { defenderAnimation: { filename: RAKSHASA_2H_R1, frame, who: "Rakshasa's Great Katana 2h R1 1" } }),
  });
};

describe("defender animation effects (Rakshasa: damage taken from players ×1.25 while attacking)", () => {
  it("a hit landing inside the event frames (9–32, both ends) does ×1.25 on every damage type", () => {
    const plain = kgsHitOnRakshasa();
    for (const frame of [9, 17, 32]) {
      const h = kgsHitOnRakshasa(frame);
      expect(unfloored(h) / unfloored(plain)).toBeCloseTo(1.25, 10);
      expect(h.types.every((t) => t.animationRate === 1.25)).toBe(true);
      expect(h.assumptions).toContain("A16");
      expect(h.defenderEffects).toContainEqual(expect.objectContaining({ attribute: "damage taken from players ×", value: 1.25 }));
    }
  });
  it("outside the event frames nothing changes and A16 isn't listed (endurance 0: no lingering)", () => {
    for (const frame of [0, 8, 33]) {
      const h = kgsHitOnRakshasa(frame);
      expect(h.damage).toBe(kgsHitOnRakshasa().damage);
      expect(h.assumptions).not.toContain("A16");
    }
  });
  it("the Rakshasa wielder's own damage dealt is unchanged (the effect is a defender-side field)", () => {
    const atk = resolveAttack(data, rakshasa, r1);
    const h = computeHit(data, R, atk, atk.hits[0]!, K, NEUTRAL_SITUATION);
    expect(h.types.every((t) => t.animationRate === 1 && t.attackerMultiplier === 1)).toBe(true);
    expect(h.assumptions).not.toContain("A16");
  });
  it("trade: KGS 2h R1 1 into Rakshasa 2h R1 1 at the same time applies ×1.25 to the KGS hit only", () => {
    const t = computeTrade(data, K, R, r1, r1);
    const plain = kgsHitOnRakshasa();
    // These builds: KGS lands on frame 16, Rakshasa's frame 16 is inside 9–32.
    expect(t.a.landed).toBe(true);
    expect(t.a.damage!.hits[0]!.types.every((x) => x.animationRate === 1.25)).toBe(true);
    expect(t.a.damage!.total).toBeGreaterThan(plain.damage!);
    if (t.b.landed) expect(t.b.damage!.hits[0]!.types.every((x) => x.animationRate === 1)).toBe(true);
    expect(t.a.damage!.hits[0]!.assumptions).toContain("A16"); // A16 is confirmed, so meta.assumptionsUsed (unconfirmed only) leaves it out
  });
  it("explain shows the animation step", () => {
    expect(explainHit(kgsHitOnRakshasa(17), "kgs").join("\n")).toMatch(/× animation effects 1\.25(00)? \(A16/);
  });
});

describe("attacker animation effects (any weapon, read by field)", () => {
  it("bow jumping attack: SpEffect 436 multiplies attack power ×0.96 (physical, fire) at its hit frame", () => {
    const e = animationEffectsAt(data, "a051_033030", 6, "attacker", "bow 2h Jumping R1");
    expect(e.attackValueRate.physical).toBe(0.96);
    expect(e.attackValueRate.fire).toBe(0.96);
    expect(e.finalDamageRate).toEqual({ physical: 1, magic: 1, fire: 1, lightning: 1, holy: 1 });
  });
  it("Sword of Light: SpEffect 20000980 ×1.15 holy dealt on its event frames (18–20); later it is only lingering → not applied, named", () => {
    expect(animationEffectsAt(data, "a902_040000", 18, "attacker", "x").finalDamageRate.holy).toBe(1.15);
    const later = animationEffectsAt(data, "a902_040000", 30, "attacker", "x");
    expect(later.finalDamageRate.holy).toBe(1);
    expect(later.ignored).toContainEqual(expect.objectContaining({ attribute: "damage dealt to players", reason: expect.stringMatching(/lasts 60 s after its event.*A16/) }));
  });
  it("flail charged R2: the +15/+35 physical charge steps (1903/1904) end before the hit and are reported, not added", () => {
    const e = animationEffectsAt(data, "a034_032500", 61, "attacker", "flail 2h Charged R2 1");
    expect(e.attackValueRate).toEqual({ physical: 1, magic: 1, fire: 1, lightning: 1, holy: 1 });
    expect(e.ignored.map((i) => i.attribute)).toEqual(["physicsAttackPower", "physicsAttackPower"]);
  });
  it("counter-hit window #45 stays A4's: never read here", () => {
    const e = animationEffectsAt(data, RAKSHASA_2H_R1, 20, "defender", "x");
    expect(e.applied.map((a) => a.cite)).toEqual([expect.stringMatching(/^A16 \(SpEffectParam 5665200/)]);
  });
});

describe("damage-level overrides (docs/09 Q22: named, not modelled)", () => {
  it("Scythe 2h Charged R2 1 has SpEffect 6361 on frames 35–66", () => {
    expect(damageLevelOverridesAt(data, "a225_032500", 40)).toEqual([{ id: 6361, range: [35, 66] }]);
    expect(damageLevelOverridesAt(data, "a225_032500", 34)).toEqual([]);
  });
});
