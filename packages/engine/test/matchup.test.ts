// Matchup tools: they reuse computeAttack / hitsToKill / computeTrade, so the checks are (1) the numbers equal the engine's own for the
// same inputs (incl. the planner-verified 286/243), (2) frame data matches the data facts in golden/frames.json, (3) A7: input delay
// is additive and 0 changes nothing.
import { describe, expect, it } from "vitest";
import { loadLadderRuleset } from "@ertc/data";
import { data } from "./data.ts";
import { goldenDamage, goldenFrames, goldenSummary } from "./fixtures.ts";
import type { Build } from "../src/types.ts";
import { prepareFighter } from "../src/duel/fighter.ts";
import { computeTrade } from "../src/interaction/trade.ts";
import { armourVsOpponent, keyAttacks, matchupReport, statusProcs, tradeTiming, whatIf } from "../src/tools/matchup.ts";
import { frameData, frameDataTool } from "../src/tools/frames.ts";

const ruleset = loadLadderRuleset();
const g = goldenDamage().builds;
const STR = g["str-shamshir-125"] as unknown as Build;
const DEX = g["dex-shamshir-125"] as unknown as Build;
const ME = goldenSummary().builds["dextra-erpvp-164"] as unknown as Build;

describe("matchup_report", () => {
  it("reproduces the planner-verified 2H R1 trade (286 / 243, base scenario)", () => {
    const r = matchupReport(data, ruleset, { build: STR }, { build: DEX }, { scenario: "base", attacksA: [{ attack: "2h R1 1" }], attacksB: [{ attack: "2h R1 1" }] });
    expect([r.aToB[0]!.damage, r.bToA[0]!.damage]).toEqual([286, 243]);
  });
  it("default attacks are the main weapon's key attacks plus its skill (seals skipped)", () => {
    const names = keyAttacks(data, ME).map((a) => a.attack);
    expect(names).toContain("1h R1 1");
    expect(names).toContain("2h R2 1 Release");
    expect(names.at(-1)).toBe("Beast's Roar - Roar");
  });
  it("zer0's 138 build (Thunderbolt on a Lightning Miséricorde in right slot 2) works", () => {
    const inv = goldenSummary().builds["dextra-138"] as unknown as Build;
    const r = matchupReport(data, ruleset, { build: ME }, { build: inv });
    expect(r.bToA[0]!.weapon).toBe("Backhand Blade");
    expect(r.bToA.every((x) => !x.error)).toBe(true);
    const thunder = matchupReport(data, ruleset, { build: inv }, { build: ME }, { attacksA: [{ attack: "1h R1 1", slot: 1 }] });
    expect(thunder.aToB[0]).toMatchObject({ weapon: "Miséricorde" });
    expect(thunder.aToB[0]!.error).toBeUndefined();
  });
  it("a slot whose ash the game doesn't allow doesn't block the default report", () => {
    const b = { ...ME, rightHand: [ME.rightHand[0]!, { weapon: "Hand Axe", infusion: "Standard", upgrade: 25, ashOfWar: "Storm Blade" }] } as Build;
    expect(matchupReport(data, ruleset, { build: b }, { build: ME }).aToB.every((x) => !x.error)).toBe(true);
  });
  it("stagger flag = first hit's poise damage ≥ defender poise", () => {
    const r = matchupReport(data, ruleset, { build: DEX }, { build: ME });
    for (const row of r.aToB) if (!row.error) expect(row.staggersOnFirstHit).toBe(row.poiseDamageFirstHit >= r.b.poise);
  });
});

describe("what_if", () => {
  it("an empty edit changes nothing", () => {
    const r = whatIf(data, ruleset, { build: ME }, {}, { build: STR });
    for (const w of r.rows) expect(w.after).toEqual(w.before);
  });
  it("moving vigor to dex: less HP, more damage dealt, same damage taken per hit", () => {
    const r = whatIf(data, ruleset, { build: ME }, { addStats: { vig: -2, dex: 2 } }, { build: STR });
    expect(r.after.maxHp).toBeLessThan(r.before.maxHp);
    for (const w of r.rows.filter((x) => x.direction === "dealt" && x.before.damage !== null)) expect(w.after.damage!).toBeGreaterThanOrEqual(w.before.damage!);
    for (const w of r.rows.filter((x) => x.direction === "taken")) expect(w.after.damage).toBe(w.before.damage);
  });
});

describe("armour_vs_opponent", () => {
  it("the build's own armour gives the same damage taken as matchup_report", () => {
    const m = matchupReport(data, ruleset, { build: ME }, { build: STR });
    const r = armourVsOpponent(data, { build: ME }, [{ label: "as built" }, { label: "strike", legs: "Bull-Goat Greaves" }], { build: STR });
    expect(r.sets[0]!.rows.map((x) => x.damage)).toEqual(m.bToA.map((x) => x.damage));
    expect(r.sets[1]!.armour.legs).toBe("Bull-Goat Greaves");
  });
});

describe("status_procs", () => {
  const procs = (secondsBetweenAttacks?: number) =>
    statusProcs(data, { build: ME }, { attack: "1h R1 1" }, { build: STR }, secondsBetweenAttacks === undefined ? {} : { secondsBetweenAttacks }).statuses.find((s) => s.status === "bleed")!;
  it("back-to-back = resistance ÷ buildup, rounded up; 0 s gap is the same", () => {
    const s = procs();
    expect(s.attacksToProc).toBe(Math.ceil(s.resistance / s.buildupPerAttack));
    expect(procs(0).attacksToProcWithDrain).toBe(s.attacksToProc);
  });
  it("drain between attacks needs more attacks; drain that outpaces buildup never procs", () => {
    const s = procs(1);
    expect(s.attacksToProcWithDrain!).toBeGreaterThan(s.attacksToProc!);
    expect(procs(s.buildupPerAttack / s.drainPerSecond + 1).attacksToProcWithDrain).toBeNull();
  });
});

describe("frame_data", () => {
  // golden/frames.json fr-sham-2h-r1 (data indices; tools show index + 1, A2).
  const fr = goldenFrames().cases.find((c) => c.id === "fr-sham-2h-r1")!.expected as { activeFrames: [number, number]; counterFramesSpEffect45: [number, number]; cancels: { RightAttack: [number, number]; Dodge: [number, number] } };
  it("matches the Shamshir 2H R1 frame facts", () => {
    const f = frameData(data, STR, { attack: "2h R1 1" });
    expect(f.activeFrames).toEqual([[fr.activeFrames[0] + 1, fr.activeFrames[1] + 1]]);
    expect(f.counterHitWindow).toEqual([[fr.counterFramesSpEffect45[0] + 1, fr.counterFramesSpEffect45[1] + 1]]);
    expect(f.recovery.RightAttack).toBe(fr.cancels.RightAttack[0] + 1);
    expect(f.recovery.Dodge).toBe(fr.cancels.Dodge[0] + 1);
    expect(f.startup).toBe(fr.activeFrames[0] + 1);
  });
  it("flags release attacks where the planner's startup and the animation disagree (Q19)", () => {
    expect(frameData(data, STR, { attack: "2h R2 1 Release" }).notes.join(" ")).toMatch(/differs from the animation's first active frame/);
  });
  it("punish check: input delay is additive and 0 changes nothing (A7); result names A14", () => {
    const run = (inputDelay?: number) => frameDataTool(data, ME, [{ attack: "1h R1 1" }], { opponent: STR, opponentAttack: { attack: "2h R2 1 Release" }, ...(inputDelay !== undefined && { inputDelay }) });
    const a = run(), b = run(0), c = run(3);
    expect(b.punish).toEqual(a.punish);
    expect(c.punish!.rows[0]!.margin).toBe(a.punish!.rows[0]!.margin! - 3);
    const row = a.punish!.rows[0]!;
    expect(row.lands).toBe(row.startup <= a.punish!.window!);
    expect(a.meta.assumptionsUsed).toContain("A14");
  });
});

describe("trade_timing", () => {
  it("each offset's verdict is computeTrade's, and the ranges cover every offset once", () => {
    const r = tradeTiming(data, { build: STR }, { build: DEX }, { attack: "2h R1 1" }, { attack: "2h R1 1" }, { from: -10, to: 10, scenario: "base" });
    expect(r.ranges[0]!.from).toBe(-10);
    expect(r.ranges.at(-1)!.to).toBe(10);
    for (let i = 1; i < r.ranges.length; i++) expect(r.ranges[i]!.from).toBe(r.ranges[i - 1]!.to + 1);
    const fa = prepareFighter(data, STR, { scenario: "base" }, "A");
    const fb = prepareFighter(data, DEX, { scenario: "base" }, "B");
    for (const offset of [-10, 0, 10]) {
      const v = computeTrade(data, fa, fb, { attack: "2h R1 1" }, { attack: "2h R1 1" }, { offset }).verdict;
      const want = v.kind === "trade" ? "trade" : v.kind === "no-trade" ? `${v.winner} wins` : "unknown";
      expect(r.ranges.find((x) => offset >= x.from && offset <= x.to)!.verdict).toBe(want);
    }
  });
});
