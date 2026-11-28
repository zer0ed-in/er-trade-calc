// gen/1.17/ash-compat.json is generated (data:build) from the committed raw files; it must rebuild byte-for-byte.
// The first build was checked identical to a reference file built separately (2026-11-13).
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildAshCompat, extractPlannerAshes } from "../scripts/lib/ash-compat.ts";

const raw = (f: string) => readFileSync(new URL(`../raw/emilia/1.17/${f}`, import.meta.url), "utf8");
const gen = (f: string) => readFileSync(new URL(`../gen/1.17/${f}`, import.meta.url), "utf8");

// Emilia's source files are kept locally only (not in the public repo): without them this check is skipped.
const haveRaw = existsSync(new URL("../raw/emilia/1.17/notifications-BNvikVlY.js", import.meta.url));

describe.skipIf(!haveRaw)("ash-compat.json", () => {
  const ashes = haveRaw ? extractPlannerAshes(raw("notifications-BNvikVlY.js")) : ({} as ReturnType<typeof extractPlannerAshes>);
  it("reads all 116 ashes, including ones the planner stores by variable reference (Gravitas)", () => {
    expect(Object.keys(ashes)).toHaveLength(116);
    expect(ashes.Gravitas!.armament_categories.length).toBeGreaterThan(0);
  });
  it("names every weapon exactly as weapons.json does (accents included)", () => {
    // Keyed by the armaments key once ("Misericorde"), which made every ash on Miséricorde look disallowed (zer0, 2026-11-27).
    const doc = JSON.parse(gen("ash-compat.json"));
    const weapons = new Set((JSON.parse(gen("weapons.json")) as { name: string }[]).map((w) => w.name));
    expect(Object.keys(doc.weapons).filter((n) => !weapons.has(n))).toEqual([]);
    expect(doc.weapons["Miséricorde"].ashes["Thunderbolt"]).toContain("Lightning");
  });
  it("rebuilds the committed file exactly", () => {
    const built = buildAshCompat(JSON.parse(raw("armaments.json")), ashes, JSON.parse(raw("SwordArtsParam.json")), JSON.parse(gen("weapon-arts.json")), "1.17");
    expect(built).toBe(gen("ash-compat.json"));
  });
  it("applies the planner rule: class, DLC exclusion pairs, infusion on both ash and weapon", () => {
    const doc = JSON.parse(gen("ash-compat.json"));
    expect(doc.weapons.Shamshir.ashes["Spinning Slash"]).toContain("Keen");
    expect(doc.weapons.Shamshir.ashes["Ice Spear"]).toBeUndefined(); // Curved Sword isn't an Ice Spear class
    expect(doc.weapons.Cinquedea.somber).toBe(true);
    expect(doc.weapons.Cinquedea.ashes).toEqual({});
  });
});
