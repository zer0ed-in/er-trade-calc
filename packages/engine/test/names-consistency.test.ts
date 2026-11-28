// Name consistency across data files (2026-11-27 audit). Files are built from different sources (planner tables, game params,
// Tom's data); when one spells a name differently, lookups silently miss (Miséricorde ashes, unique skills, a ladder ban).
import { describe, expect, it } from "vitest";
import { loadLadderRuleset } from "@ertc/data";
import { data } from "./data.ts";
import { listAttacks } from "../src/attacks/attacks.ts";
import { prepareFighter } from "../src/duel/fighter.ts";
import { checkLegality } from "../src/legality/ladder.ts";
import { normaliseName } from "../src/tools/names.ts";
import type { Build } from "../src/types.ts";

const strong = (weapon: string, ashOfWar?: string): Build => ({
  class: "Vagabond", stats: { vig: 60, mnd: 20, end: 40, str: 60, dex: 60, int: 40, fth: 40, arc: 40 },
  rightHand: [{ weapon, infusion: "Standard", upgrade: data.weaponMeta.get(weapon)!.somber ? 10 : 25, ...(ashOfWar && { ashOfWar }) }],
  leftHand: [], armour: {}, talismans: [], buffs: [],
});

describe("names agree across data files", () => {
  it("every weapon has AR data and a moveset under the same name; every ash-compat weapon is a weapon", () => {
    const weapons = [...data.weaponMeta.keys()];
    const ar = new Set([...data.arWeapons.keys()].map((k) => k.split("|")[0]));
    expect(weapons.filter((w) => !ar.has(w))).toEqual([]);
    expect(weapons.filter((w) => !data.movesets.has(w))).toEqual([]);
    expect(Object.keys(data.raw.ashCompat.weapons).filter((w) => !data.weaponMeta.has(w))).toEqual([]);
  });
  it("every skill label on an ash-taking weapon's moveset matches a skill name (ignoring punctuation)", () => {
    const skills = new Set([...data.weaponArts.keys(), ...Object.keys(data.raw.ashCompat.ashes), "Kick"].map(normaliseName));
    const bad = [...data.movesets].filter(([w]) => data.weaponMeta.get(w)?.allowAshOfWar)
      .flatMap(([w, m]) => m.filter((a) => a.type === "WeaponSkill" && !skills.has(normaliseName(a.categories[0] ?? ""))).map((a) => `${w}: ${a.categories[0]}`));
    expect([...new Set(bad)]).toEqual([]);
  });
  it("unique weapons list their skill even when the planner spells it differently", () => {
    for (const [w, n] of [["Axe of Godrick", 4], ["Family Heads", 2]] as const) {
      expect(listAttacks(data, strong(w))[0]!.attacks.filter((a) => a.type === "WeaponSkill"), w).toHaveLength(n);
    }
  });
  it("the ladder's \"Painful Strikes\" ban fires on the game's \"Painful Strike\"", () => {
    const f = prepareFighter(data, strong("Dagger", "Painful Strike"), { scenario: "base" });
    expect(checkLegality(loadLadderRuleset(), { data, fighter: f }).violations.map((v) => v.rule)).toContain("Painful Strikes");
  });
});
