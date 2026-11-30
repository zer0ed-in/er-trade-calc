// Optimizers: every "best" is checked against a brute force through the plain engine, plus the constraints each one promises.
import { describe, expect, it } from "vitest";
import { loadLadderRuleset } from "@ertc/data";
import { data } from "./data.ts";
import { goldenDamage, goldenSummary } from "./fixtures.ts";
import type { Build } from "../src/types.ts";
import { prepareFighter } from "../src/duel/fighter.ts";
import { checkLegality } from "../src/legality/ladder.ts";
import { matchupReport } from "../src/tools/matchup.ts";
import { allowedInfusions, bestInfusion, fixLegality, optimizeStats, optimizeTalismans, rankWeapons } from "../src/tools/optimize.ts";
import type { Loadout } from "../src/tools/loadout.ts";
import { inventoryListing, renderInventory } from "../src/tools/inventory.ts";
import { listAttacks, powerStancePairs, resolveAttack } from "../src/attacks/attacks.ts";

const ruleset = loadLadderRuleset();
const OPP = goldenDamage().builds["str-shamshir-125"] as unknown as Build;
const ME = (() => {
  const b = structuredClone(goldenSummary().builds["dextra-erpvp-164"]) as unknown as Build;
  b.stats.vig = 58; // zer0's RL 125 duels build
  return b;
})();
const damageOf = (b: Build, attacks: { attack: string }[]) =>
  matchupReport(data, ruleset, { build: b }, { build: OPP }, { attacksA: attacks, attacksB: [{ attack: "1h R1 1" }] }).aToB.reduce((a, r) => a + (r.damage ?? 0), 0);

describe("best_infusion", () => {
  it("tries every allowed infusion and its best equals a brute force", () => {
    const r = bestInfusion(data, { build: ME }, { build: OPP });
    expect(r.results.map((c) => c.label).sort()).toEqual(allowedInfusions(data, ME.rightHand[0]!).sort());
    const attacks = r.results[0]!.rows.map((x) => ({ attack: x.attack }));
    const brute = allowedInfusions(data, ME.rightHand[0]!).map((inf) => damageOf({ ...ME, rightHand: [{ ...ME.rightHand[0]!, infusion: inf }, ...ME.rightHand.slice(1)] }, attacks));
    expect(r.results[0]!.score).toBe(Math.max(...brute));
  });
  it("unique weapons can only be Standard", () => {
    expect(allowedInfusions(data, { weapon: "Hand of Malenia", infusion: "Standard", upgrade: 10 })).toEqual(["Standard"]);
  });
});

describe("rank_weapons", () => {
  it("ranks a category by the attack, each weapon at its best infusion", () => {
    const r = rankWeapons(data, { build: ME }, { build: OPP }, { category: "Katana", attack: "1h R1 1", top: 50 });
    for (let i = 1; i < r.results.length; i++) expect(r.results[i - 1]!.score).toBeGreaterThanOrEqual(r.results[i]!.score);
    const first = r.results[0]!;
    const best = bestInfusion(data, { build: first.build! }, { build: OPP }, { attacks: [{ attack: "1h R1 1" }] });
    expect(first.score).toBe(best.results[0]!.score);
  });
  it("skips weapons too heavy for the roll in a loadout", () => {
    const tight: Loadout[] = [{ label: "Erdtree", talismans: ["Ritual Sword Talisman", "Ritual Shield Talisman", "Crimson Amber Medallion +3", "Erdtree's Favor +2"], leftHand: ["Hand Axe"] }];
    const r = rankWeapons(data, { build: ME }, { build: OPP }, { weapons: ["Wakizashi", "Greatsword"], attack: "1h R1 1", loadouts: tight });
    expect(r.results.map((c) => c.build!.rightHand[0]!.weapon)).toEqual(["Wakizashi"]);
    expect(r.skipped.join(" ")).toMatch(/Greatsword: too heavy for Medium roll in Erdtree/);
  });
});

describe("optimize_stats", () => {
  it("finds the brute-force best str/dex split at the same rune level", () => {
    const r = optimizeStats(data, ruleset, { build: ME }, { build: OPP }, { free: ["str", "dex"], min: { str: 15 }, max: { str: 30 } });
    const attacks = r.results[0]!.rows.map((x) => ({ attack: x.attack }));
    const pool = ME.stats.str + ME.stats.dex;
    let best = -1;
    for (let str = 15; str <= 30; str++) best = Math.max(best, damageOf({ ...ME, stats: { ...ME.stats, str, dex: pool - str } }, attacks));
    expect(r.results[0]!.score).toBe(best);
    for (const c of r.results) expect(c.build!.stats.str + c.build!.stats.dex).toBe(pool);
  });
  it("never breaks the attacking weapon's requirements (Wakizashi needs 11 str)", () => {
    const r = optimizeStats(data, ruleset, { build: ME }, { build: OPP }, { free: ["str", "dex"], top: 20 });
    for (const c of r.results) expect(c.build!.stats.str).toBeGreaterThanOrEqual(11);
  });
});

describe("optimize_talismans", () => {
  it("keeps fixed talismans, skips banned and conflicting ones, and beats or matches the current set", () => {
    const r = optimizeTalismans(data, ruleset, { build: ME }, { build: OPP }, { fixed: ["Ritual Sword Talisman"], top: 10 });
    expect(r.results[0]!.score).toBeGreaterThanOrEqual(r.current!.score);
    for (const c of r.results) {
      const t = c.build!.talismans;
      expect(t).toContain("Ritual Sword Talisman");
      expect(t).not.toContain("Shard of Alexander");
      expect(t.filter((x) => x.startsWith("Crimson Amber Medallion")).length).toBeLessThanOrEqual(1);
      expect(checkLegality(ruleset, { data, fighter: prepareFighter(data, c.build!, { scenario: "duel-start" }) }).violations).toEqual([]);
    }
  });
  it("defence ranks by attacks to kill you first", () => {
    const r = optimizeTalismans(data, ruleset, { build: ME }, { build: OPP }, { goal: "defence", top: 5 });
    const htk = (c: (typeof r.results)[number]) => c.rows.reduce((a, x) => a + (x.attacksToKill ?? 0), 0);
    for (let i = 1; i < r.results.length; i++) expect(htk(r.results[i - 1]!)).toBeGreaterThanOrEqual(htk(r.results[i]!));
  });
});

describe("fix_legality", () => {
  it("removes banned items, fixes rune level (vigor above 60 first) and re-checks", () => {
    // vig 96 (RL 163): not the PSN exception (RL 164 at 99 vigor), so the rune level is fixed to 125.
    const bad: Build = { ...ME, talismans: ["Shard of Alexander", "Erdtree's Favor +2"], armour: { ...ME.armour, body: "Briar Armor" }, stats: { ...ME.stats, vig: 96 } };
    const r = fixLegality(data, ruleset, bad);
    expect(r.legalNow).toBe(false);
    expect(r.edits).toEqual({ armour: { body: null }, talismans: ["Erdtree's Favor +2"], addStats: { vig: -36, dex: -2 } });
    expect(r.legalAfter).toBe(true);
    expect(r.remaining).toEqual([]);
  });
  it("a legal build needs no edits", () => {
    const r = fixLegality(data, ruleset, ME);
    expect([r.legalNow, r.edits, r.fixes]).toEqual([true, {}, []]);
  });
});

// zer0, 2026-11-30: "best stat spread for power-stanced Treespears" returned nothing for the paired L1.
describe("power stance in the optimizers", () => {
  const TS = { weapon: "Treespear", infusion: "Standard", upgrade: 25 };
  const PAIR: Build = { ...ME, stats: { ...ME.stats, str: 16, dex: 40, fth: 20 }, rightHand: [TS], leftHand: [TS] };
  it("the default attacks include Paired L1 1 when both hands hold the same weapon type, and not otherwise", () => {
    const r = optimizeStats(data, ruleset, { build: PAIR }, { build: OPP }, { free: ["str", "dex", "fth"] });
    expect(r.results[0]!.rows.map((x) => x.attack)).toContain("Paired L1 1");
    expect(r.results[0]!.rows.find((x) => x.attack === "Paired L1 1")!.hand).toBe("left");
    const mixed: Build = { ...PAIR, leftHand: [{ weapon: "Wakizashi", infusion: "Keen", upgrade: 25 }] };
    const m = optimizeStats(data, ruleset, { build: mixed }, { build: OPP }, { free: ["str", "dex", "fth"] });
    expect(m.results[0]!.rows.map((x) => x.attack)).not.toContain("Paired L1 1");
    const t = optimizeTalismans(data, ruleset, { build: PAIR }, { build: OPP }, { top: 1, roll: "Heavy" }); // two Treespears don't medium-roll in ME's armour
    expect(t.results[0]!.rows.map((x) => x.attack)).toContain("Paired L1 1");
  });
  it("a Paired attack asked from the right hand is an error saying so, not an empty ranking", () => {
    expect(() => optimizeStats(data, ruleset, { build: PAIR }, { build: OPP }, { free: ["str", "dex", "fth"], attacks: [{ attack: "Paired L1 1", hand: "right" }] }))
      .toThrow(/"Paired L1 1" is a left-hand attack .* leave hand out or use hand "left"/);
    const ok = optimizeStats(data, ruleset, { build: PAIR }, { build: OPP }, { free: ["str", "dex", "fth"], attacks: [{ attack: "Paired L1 1" }] });
    expect(ok.results.length).toBeGreaterThan(0);
  });
  it("when no split meets the requirements, the result says so", () => {
    const r = optimizeStats(data, ruleset, { build: PAIR }, { build: OPP }, { free: ["str", "dex", "fth"], max: { fth: 10 }, attacks: [{ attack: "Paired L1 1" }] });
    expect(r.results).toEqual([]);
    expect(r.skipped[0]).toMatch(/no split of these stats meets the attacking weapons' requirements within the given min\/max/);
  });
});

// zer0, 2026-11-30: builds keep the off-hand twin in any slot (zer0's own: left 1 empty, 2 a seal, 3 the Treespear). The calculator
// pairs the slots itself; where it can't, the error names the call that works. Power stance = same category in both hands (in game).
describe("power stance in any slot", () => {
  const TS = { weapon: "Treespear", infusion: "Standard", upgrade: 25 };
  const SEAL = { weapon: "Frenzied Flame Seal", infusion: "Standard", upgrade: 10 };
  const BASE: Build = { ...ME, stats: { ...ME.stats, str: 16, dex: 40, fth: 20 }, rightHand: [TS] };
  const SLOT3: Build = { ...BASE, leftHand: [null, SEAL, TS] };
  const SLOT1: Build = { ...BASE, leftHand: [TS] };
  const rows = (b: Build, attack: { attack: string; hand?: "left" | "right"; slot?: number }) =>
    matchupReport(data, ruleset, { build: b }, { build: OPP }, { attacksA: [attack], attacksB: [{ attack: "1h R1 1" }], scenario: "duel-start" }).aToB[0]!;

  it("lists the pair and offers Paired attacks only on the left slot that pairs", () => {
    expect(powerStancePairs(data, SLOT3)).toEqual([{ right: 0, left: 2, rightWeapon: "Treespear", leftWeapon: "Treespear", category: expect.any(String) }]);
    const left = listAttacks(data, SLOT3).filter((l) => l.hand === "left");
    const seal = left.find((l) => l.slot === 1)!, spear = left.find((l) => l.slot === 2)!;
    expect(seal.attacks.some((a) => a.name.startsWith("Paired"))).toBe(false);
    expect(spear.pairedWith).toEqual(["right 1 Treespear"]);
    expect(spear.attacks.map((a) => a.name)).toContain("Paired L1 1");
    const unpaired: Build = { ...BASE, leftHand: [{ weapon: "Wakizashi", infusion: "Keen", upgrade: 25 }] };
    expect(listAttacks(data, unpaired).find((l) => l.hand === "left")!.attacks.some((a) => a.name.startsWith("Paired"))).toBe(false);
  });

  it("with no slot given, uses the pair, names it, and the damage is the same as with the twin in left slot 1", () => {
    const atk = resolveAttack(data, SLOT3, { attack: "Paired L1 1" });
    expect(atk.slotIndex).toBe(2);
    expect(atk.pairedWith).toBe("right 1 Treespear + left 3 Treespear");
    const r3 = rows(SLOT3, { attack: "Paired L1 1" });
    expect(r3).toMatchObject({ hand: "left", slot: 3, pairedWith: "right 1 Treespear + left 3 Treespear" });
    expect(r3.damage).toBe(rows(SLOT1, { attack: "Paired L1 1" }).damage);
  });

  it("the optimizer and matchup defaults include the paired L1 from slot 3", () => {
    const o = optimizeStats(data, ruleset, { build: SLOT3 }, { build: OPP }, { free: ["str", "dex", "fth"] });
    expect(o.results[0]!.rows.find((x) => x.attack === "Paired L1 1")).toMatchObject({ slot: 3, pairedWith: "right 1 Treespear + left 3 Treespear" });
    const m = matchupReport(data, ruleset, { build: SLOT3 }, { build: OPP }, { scenario: "duel-start" });
    expect(m.aToB.map((x) => x.attack)).toContain("Paired L1 1");
  });

  it("errors say which call works: a slot that doesn't pair, or no pair at all", () => {
    expect(() => resolveAttack(data, SLOT3, { attack: "Paired L1 1", hand: "left", slot: 1 }))
      .toThrow(/Left slot 2 \(Frenzied Flame Seal\) doesn't power-stance.*right 1 Treespear \+ left 3 Treespear → hand "left", slot 3/);
    const unpaired: Build = { ...BASE, leftHand: [SEAL] };
    expect(() => resolveAttack(data, unpaired, { attack: "Paired L1 1" }))
      .toThrow(/power-stance attack: it needs two weapons of the same category.*no pair.*pairs itself when two-handed.*"2h" attacks/);
  });

  it("a weapon that pairs itself when two-handed (Pata) uses its 2h attacks; one Pata has no power stance", () => {
    const pata: Build = { ...BASE, stats: { ...BASE.stats, str: 30, dex: 40 }, rightHand: [{ weapon: "Pata", infusion: "Standard", upgrade: 25 }], leftHand: [] };
    expect(rows(pata, { attack: "2h R1 1" }).damage).toBeGreaterThan(0);
    expect(() => resolveAttack(data, pata, { attack: "Paired L1 1" })).toThrow(/no pair/);
  });
});

// A15 (zer0, 2026-11-30): which hand does each paired hit is unknown, so a main-hand buff on a paired attack is refused, not dropped.
describe("paired attacks and main-hand buffs (A15)", () => {
  const TS = { weapon: "Treespear", infusion: "Standard", upgrade: 25 };
  const PAIR: Build = { ...ME, stats: { ...ME.stats, str: 16, dex: 40, fth: 20 }, rightHand: [TS], leftHand: [TS] };
  const GREASED: Build = { ...PAIR, buffs: ["Lightning Grease"] };
  const row = (b: Build, attack: string) =>
    matchupReport(data, ruleset, { build: b }, { build: OPP }, { attacksA: [{ attack }], attacksB: [{ attack: "1h R1 1" }], scenario: "duel-start" });
  it("with a grease on: the paired attack is not calculated, and the reason says so plainly", () => {
    const r = row(GREASED, "Paired L1 1").aToB[0]!;
    expect(r.damage).toBeNull();
    expect(r.error).toMatch(/Paired L1 1 with Lightning Grease on the main-hand weapon.*doesn't say which hits of a power-stance string come from the main-hand \(buffed\) weapon \(A15\).*remove the buff to see the paired attack without it/);
  });
  it("the main-hand attacks still get the grease; without a buff the paired attack is calculated and lists A15", () => {
    const greasedR1 = row(GREASED, "1h R1 1").aToB[0]!.damage!;
    expect(greasedR1).toBeGreaterThan(row(PAIR, "1h R1 1").aToB[0]!.damage!);
    const plain = row(PAIR, "Paired L1 1");
    expect(plain.aToB[0]!.damage).toBeGreaterThan(0);
    expect(plain.meta.assumptionsUsed).toContain("A15");
    expect(row(PAIR, "1h R1 1").meta.assumptionsUsed).not.toContain("A15");
  });
});

describe("list_inventory (engine part)", () => {
  const inv = { weapons: [{ name: "Nagakiba", count: 68 }, { name: "Treespear", count: 2 }, { name: "Not A Weapon", count: 1 }], talismans: [{ name: "Dagger Talisman", count: 3 }], armour: { head: [{ name: "Iron Helmet", count: 1 }], body: [], arms: [], legs: [] } };
  it("adds requirements, category and somber from game data; unknown names are kept with a note", () => {
    const r = inventoryListing(data, inv, "weapons");
    expect(r.weapons![1]).toEqual({ name: "Treespear", count: 2, category: "Great Spear", requirements: { str: 15, dex: 22, fth: 18 }, somber: false });
    expect(r.weapons![2]).toMatchObject({ name: "Not A Weapon", category: null, somber: null });
    expect(r.notes[0]).toMatch(/Not A Weapon: not in the game data/);
    expect(r.armour).toBeUndefined();
    expect(r.talismans).toBeUndefined();
  });
  it("renders one line per unique item with ×n", () => {
    const t = renderInventory(inventoryListing(data, inv, "all"), "Your");
    expect(t).toMatch(/  Nagakiba ×68 — Katana; str \d+ \/ dex \d+/);
    expect(t).toMatch(/Talismans \(1\): Dagger Talisman ×3/);
    expect(t).toMatch(/  head: Iron Helmet\n  body: none/);
  });
});
