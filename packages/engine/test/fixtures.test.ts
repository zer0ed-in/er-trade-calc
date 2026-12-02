import { describe, expect, it } from "vitest";
import * as fx from "./fixtures.ts";
import { ASSUMPTIONS } from "../src/assumptions.ts";

describe("fixtures load and validate", () => {
  it.each([
    ["ar", fx.goldenAr],
    ["damage", fx.goldenDamage],
    ["defences", fx.goldenDefences],
    ["poise", fx.goldenPoise],
    ["misc", fx.goldenMisc],
    ["frames", fx.goldenFrames],
    ["attacks", fx.goldenAttacks],
    ...(fx.haveFixture(fx.EVIDENCE_PVE_FIXTURE) ? [["evidence-pve", fx.goldenEvidencePve] as const] : []),
    ...(fx.haveFixture(fx.IN_GAME_FIXTURE) ? [["in-game", fx.goldenInGame] as const] : []),
    ["summary", fx.goldenSummary],
    ["ruleset", fx.ladderRuleset],
  ] as const)("%s", (_name, load) => {
    expect(() => load()).not.toThrow();
  });

  it("damage cases reference builds that exist", () => {
    const damage = fx.goldenDamage();
    for (const c of damage.cases) {
      expect(damage.builds[c.attacker], c.id).toBeDefined();
      expect(damage.builds[c.defender], c.id).toBeDefined();
    }
  });

  it("the RL sweep has 32 planner points (16 each direction)", () => {
    const sweep = fx.goldenDamage().cases.filter((c) => c.id.startsWith("sweep-"));
    expect(sweep).toHaveLength(32);
  });
});

describe("assumptions file", () => {
  it("has A1–A16 (A10 removed: Kick now comes from data) with ids matching keys", () => {
    expect(Object.keys(ASSUMPTIONS)).toEqual(["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A11", "A12", "A13", "A14", "A15", "A16"]);
    for (const [key, a] of Object.entries(ASSUMPTIONS)) expect(a.id).toBe(key);
  });
});
