// Build tools: names, edit_build, build_summary (planner-verified), load_planner, find_armour, compare_sets, poise_check.
import { describe, expect, it } from "vitest";
import { loadLadderRuleset } from "@ertc/data";
import { data } from "./data.ts";
import { goldenDamage, goldenSummary } from "./fixtures.ts";
import type { Build } from "../src/types.ts";
import { findItem, normaliseBuild, resolveName } from "../src/tools/names.ts";
import { editBuild } from "../src/tools/edit.ts";
import { buildSummary } from "../src/tools/summary.ts";
import { planLoad } from "../src/tools/load.ts";
import { compareSets, findArmour, setStats } from "../src/tools/armour.ts";
import { poiseCheck } from "../src/tools/poise.ts";
import { loadoutFighter, type Loadout } from "../src/tools/loadout.ts";

const ruleset = loadLadderRuleset();
const summary = goldenSummary();
const build = (id: string) => structuredClone(summary.builds[id]) as unknown as Build;
const R = ["Ritual Sword Talisman", "Ritual Shield Talisman"];

// zer0's duels loadouts (2026-11-27): Erdtree's Favor +2 with Rakshasa + Hand Axe; Great-Jar's with KGS + Arbalest; Millicent's only with Great-Jar's.
const duelLoadouts: Loadout[] = [
  { label: "Erdtree", talismans: [...R, "Crimson Amber Medallion +3", "Erdtree's Favor +2"], rightHand: ["Rakshasa's Great Katana"], leftHand: ["Hand Axe"] },
  { label: "Jar", talismans: [...R, "Crimson Amber Medallion +3", "Great-Jar's Arsenal"], rightHand: ["Knight's Greatsword"], leftHand: ["Arbalest"] },
  { label: "Jar Millicent", talismans: [...R, "Millicent's Prosthesis", "Great-Jar's Arsenal"], rightHand: ["Knight's Greatsword"], leftHand: ["Arbalest"] },
];
const duel125 = () => {
  const b = build("dextra-erpvp-164");
  b.stats.vig = 58;
  return b;
};

describe("names", () => {
  it("matches spelling variants exactly and only exactly", () => {
    expect(resolveName(data, "weapon", "Misericorde")).toEqual({ name: "Miséricorde", renamed: "Misericorde → Miséricorde" });
    expect(resolveName(data, "armour", "imp head lion", "head").name).toBe("Imp Head (Lion)");
    expect(resolveName(data, "talisman", "erdtrees favor +2").name).toBe("Erdtree's Favor +2");
    expect(() => resolveName(data, "weapon", "Nagakeba")).toThrow(/Did you mean: Nagakiba/);
    expect(() => resolveName(data, "armour", "Steel Gauntlets", "head")).toThrow(/arms armour, not head/);
    // Partial names never auto-resolve, even when one result is likely.
    expect(() => resolveName(data, "talisman", "great jar")).toThrow(/Great-Jar's Arsenal/);
  });
  it("find_item lists every piece containing the query and gives item stats", () => {
    const r = findItem(data, "solitude", { kind: "armour" });
    expect(r.matches.map((m) => m.name).sort()).toEqual(["Armor of Solitude", "Armor of Solitude (Altered)", "Gauntlets of Solitude", "Greaves of Solitude", "Helm of Solitude"]);
    expect(findItem(data, "imp head lion").exact?.details).toMatchObject({ slot: "head", weight: 8.1, poise: 13, effects: ["Vigor +2"] });
  });
  it("normaliseBuild leaves exact builds unchanged", () => {
    const b = build("dextra-138");
    expect(normaliseBuild(data, b)).toEqual({ build: b, renamed: [] });
  });
});

describe("edit_build", () => {
  it("moves 2 vigor to dex at the same rune level", () => {
    const r = editBuild(data, ruleset, build("dextra-erpvp-164"), { addStats: { vig: -2, dex: 2 } });
    expect(r.build.stats).toMatchObject({ vig: 95, dex: 58 });
    expect(r.runeLevel).toEqual({ before: 164, after: 164 });
    expect(r.changes).toEqual(["vig: 97 → 95", "dex: 56 → 58"]);
  });
  it("swaps a talisman, a piece and a weapon by loose name and warns about requirements", () => {
    const r = editBuild(data, ruleset, duel125(), {
      swapTalismans: [{ from: "crimson amber medallion +3", to: "millicents prosthesis" }],
      armour: { legs: "bull goat greaves" },
      weapons: [{ hand: "right", slot: 1, weapon: "Nagakiba", infusion: "keen" }],
      addStats: { str: -3, dex: 3 },
    });
    expect(r.build.talismans).toContain("Millicent's Prosthesis");
    expect(r.build.armour.legs).toBe("Bull-Goat Greaves");
    expect(r.build.rightHand[0]).toEqual({ weapon: "Nagakiba", infusion: "Keen", upgrade: 25 });
    expect(r.warnings).toContain("Nagakiba needs strength 18 (have 15) — met when two-handed");
    expect(r.runeLevel.after).toBe(125);
  });
  it("rejects an ash the weapon can't take", () => {
    expect(() => editBuild(data, ruleset, duel125(), { weapons: [{ hand: "left", slot: 3, ashOfWar: "Storm Blade" }] })).toThrow(/can't go on Hand Axe/);
  });
});

describe("build_summary reproduces the planner (golden summary.json)", () => {
  it.each(summary.cases.map((c) => [c.id, c] as const))("%s", (_id, c) => {
    const s = buildSummary(data, ruleset, build(c.build), c.loadout ? [c.loadout] : undefined).loadouts[0]!;
    const e = c.expected;
    expect(s.runeLevel).toBe(e.runeLevel);
    expect([s.maxHp, s.maxFp, s.maxStamina]).toEqual([e.maxHp, e.maxFp, e.maxStamina]);
    expect(s.equipLoad).toMatchObject(e.equipLoad);
    expect(s.poise.total).toBe(e.poise);
    expect(s.defence).toEqual(e.defence);
    expect(s.negationPct).toMatchObject(e.negationPct);
    expect(s.resistances).toEqual(e.resistances);
    expect(s.attackRating.map((w) => ({ hand: w.hand, slot: w.slot, ar1h: w.ar1h }))).toEqual(e.attackRating);
  });
});

describe("load_planner", () => {
  // Engine-derived limits (same equip-load formula the summary goldens verify), reproducing the 2026-11-27 invasions answer.
  const inv = () => {
    const b = build("dextra-138");
    Object.assign(b.stats, { end: 42, dex: 64 });
    return b;
  };
  const jar = (t: string[]): Loadout => ({ talismans: t, rightHand: ["Knight's Greatsword", "Misericorde"], leftHand: ["Dueling Shield"] });
  const invLoadouts: Loadout[] = [
    { label: "Erdtree", talismans: [...R, "Crimson Amber Medallion +3", "Erdtree's Favor +2"], rightHand: ["Rakshasa's Great Katana", "Misericorde"], leftHand: ["Hand Axe"] },
    { label: "Jar", ...jar([...R, "Crimson Amber Medallion +3", "Great-Jar's Arsenal"]) },
    { label: "Jar Millicent", ...jar([...R, "Millicent's Prosthesis", "Great-Jar's Arsenal"]) },
    { label: "Jar Rotten", ...jar(["Rotten Winged Sword Insignia", "Shard of Alexander", "Millicent's Prosthesis", "Great-Jar's Arsenal"]) },
  ];
  it("gives each loadout's armour limit, the tightest, and the minimum endurance", () => {
    const p = planLoad(data, inv(), { loadouts: invLoadouts });
    expect(p.loadouts.map((l) => l.armourLimit)).toEqual([51.93, 53.14, 52.14, 51.64]);
    expect(p.tightest).toEqual({ label: "Jar Rotten", armourLimit: 51.64 });
    expect(p.minEndurance).toBe(42);
    expect(p.renamed).toContain("Misericorde → Miséricorde");
  });
  it("weapon limit + armour limit agree with the % the engine computes", () => {
    const p = planLoad(data, inv(), { loadouts: invLoadouts });
    for (const l of p.loadouts) expect(l.fits).toBe(l.percent < 70);
  });
});

describe("find_armour", () => {
  it("returns exactly what an exhaustive search returns (fixed helm, ranked by immunity)", () => {
    const b = duel125();
    const r = findArmour(data, ruleset, b, { loadouts: duelLoadouts, minPoise: 91, fixed: { head: "Imp Head (Lion)" }, rankBy: ["immunity"], top: 5, ladderLegal: false });
    // Brute force over every body × arms × legs with the same (exact, unrounded) limit and poise floor.
    const limit = Math.min(...duelLoadouts.map((l) => {
      const f = loadoutFighter(data, { ...b, armour: {} }, l);
      return 0.7 * f.equipLoad.max - f.equipLoad.weight;
    }));
    const head = data.armour.get("Imp Head (Lion)")!;
    const imm = (p: (typeof head)) => setStats([p]).resistances.immunity;
    const slot = (s: string) => [...data.armour.values()].filter((p) => p.slot === s).map((p) => ({ w: p.weight, po: p.poise, im: imm(p) }));
    const [bodies, arms, legs] = [slot("body"), slot("arms"), slot("legs")];
    const h = { w: head.weight, po: head.poise, im: imm(head) };
    const scores: number[] = [];
    for (const bd of bodies) for (const a of arms) for (const l of legs) {
      if (h.w + bd.w + a.w + l.w >= limit - 1e-9 || h.po + bd.po + a.po + l.po < 91) continue;
      scores.push(h.im + bd.im + a.im + l.im);
    }
    scores.sort((x, y) => y - x);
    expect(r.results.map((x) => x.resistances.immunity)).toEqual(scores.slice(0, 5));
  });
  it("reproduces the 2026-11-27 Imp Head duels picks", () => {
    const pick = (rankBy: "immunity" | "strike" | "holy") =>
      findArmour(data, ruleset, duel125(), { loadouts: duelLoadouts, minPoise: 91, fixed: { head: "Imp Head (Lion)" }, rankBy: [rankBy], top: 1 }).results[0]!.pieces.map((p) => p.name);
    expect(pick("immunity")).toEqual(["Imp Head (Lion)", "Verdigris Armor", "Gravebird Bracelets", "Verdigris Greaves"]);
    expect(pick("strike")).toEqual(["Imp Head (Lion)", "Lionel's Armor", "Steel Gauntlets", "Bull-Goat Greaves"]);
    expect(pick("holy")).toEqual(["Imp Head (Lion)", "Armor of Solitude", "Gauntlets of Solitude", "Tree Sentinel Greaves"]);
  });
  it("every result fits every loadout (engine re-check) and respects poise, minimums and exclusions", () => {
    const r = findArmour(data, ruleset, duel125(), { loadouts: duelLoadouts, minPoise: 91, rankBy: ["pierce", "slash", "robustness"], minimums: { strike: 33 }, exclude: ["Lionel's Armor"], excludeNegativeEffects: true, top: 10 });
    expect(r.results.length).toBeGreaterThan(0);
    for (const s of r.results) {
      expect(s.poise).toBeGreaterThanOrEqual(91);
      expect(s.negationPct.strike).toBeGreaterThanOrEqual(33);
      expect(s.pieces.map((p) => p.name)).not.toContain("Lionel's Armor");
      expect(s.effects.some((e) => e.endsWith("[negative]"))).toBe(false);
      for (const l of s.loadoutPercents) expect(l.percent).toBeLessThan(70);
    }
  });
  it("skips ladder-banned pieces by default", () => {
    const r = findArmour(data, ruleset, duel125(), { loadouts: duelLoadouts, minPoise: 0, rankBy: ["robustness"], top: 25 });
    for (const s of r.results) expect(s.pieces.some((p) => /^(Briar|Royal Remains) /.test(p.name))).toBe(false);
  });
  it("counts armour that raises endurance in the weight limit", () => {
    // Imp Head (Wolf) adds endurance: with it, sets heavier than the plain limit still fit — checked by full engine passes.
    const r = findArmour(data, ruleset, duel125(), { loadouts: duelLoadouts, minPoise: 91, fixed: { head: "Imp Head (Wolf)" }, rankBy: ["pierce"], top: 1 });
    const s = r.results[0]!;
    expect(s.weight).toBeGreaterThan(r.armourLimit);
    const armour = Object.fromEntries(s.pieces.map((p) => [p.slot, p.name]));
    for (const l of duelLoadouts) expect(loadoutFighter(data, { ...duel125(), armour }, l).equipLoad.percent).toBeLessThan(70);
  });
});

describe("compare_sets", () => {
  it("gives gain/loss against the previous set", () => {
    const r = compareSets(data, [
      { head: "Circlet of Light", body: "Verdigris Armor", arms: "Verdigris Gauntlets", legs: "Verdigris Greaves" },
      { head: "Imp Head (Lion)", body: "Verdigris Armor", arms: "Gravebird Bracelets", legs: "Verdigris Greaves" },
      { head: "Imp Head (Lion)", body: "Lionel's Armor", arms: "Steel Gauntlets", legs: "Verdigris Greaves" },
    ], { baseline: "previous" });
    expect(r.sets[0]!.delta).toBeNull();
    expect(r.sets[1]!.delta).toMatchObject({ immunity: 181 - 191, poise: 1 });
    expect(r.sets[2]!.delta!.immunity).toBe(r.sets[2]!.resistances.immunity - r.sets[1]!.resistances.immunity);
  });
});

describe("poise_check", () => {
  // Planner-verified (poise.json): Shamshir 1h R1 breaks 110 poise, 111 survives.
  const dex = goldenDamage().builds["dex-shamshir-125"] as unknown as Build;
  it("staggers 91 poise and needs 111", () => {
    const r = poiseCheck(data, dex, [{ attack: "1h R1 1" }], build("dextra-erpvp-164"));
    expect(r.staggeredAtHit).toBe(1);
    expect(r.poiseNeeded).toBe(111);
    expect(r.armourPoiseNeededWithBullGoat).toBe(Math.ceil(111 / (4 / 3)));
  });
  it("adds poise damage across back-to-back attacks", () => {
    const r = poiseCheck(data, dex, [{ attack: "1h R1 1" }, { attack: "1h R1 2" }], build("dextra-erpvp-164"), { defenderLoadout: { talismans: ["Bull-Goat's Talisman"] } });
    expect(r.hits[0]!.broke).toBe(false);
    expect(r.staggeredAtHit).toBe(2);
    expect(r.poiseNeeded).toBe(Math.floor(r.totalPoiseDamage) + 1);
  });
});
