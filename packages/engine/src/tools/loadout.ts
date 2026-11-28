// Loadouts: the talisman + weapon setups a build moves through in a duel (e.g. duel start on Erdtree's Favor, later Great-Jar's).
// Armour stays on through every swap, so armour has to fit the tightest loadout. Shared by build_summary, load_planner, find_armour.
import { prepareFighter, type Fighter } from "../duel/fighter.ts";
import type { GameData } from "../game-data.ts";
import { EngineError, type Build, type WeaponSlot } from "../types.ts";
import { resolveName } from "./names.ts";

export type Roll = "Light" | "Medium" | "Heavy";
/** Equip load % a roll must stay under (planner/game: <30 light, <70 medium, <100 heavy). */
export const ROLL_LIMIT_PCT: Record<Roll, number> = { Light: 30, Medium: 70, Heavy: 100 };

export type WeaponInput = string | { weapon: string; infusion?: string; ashOfWar?: string } | null;

export interface Loadout {
  /** e.g. "duel start", "Great-Jar". */
  label?: string;
  /** Replaces the build's talismans for this loadout. */
  talismans?: string[];
  /** Replaces the build's right-hand weapons (up to 3). A plain name means that weapon, Standard infusion. */
  rightHand?: WeaponInput[];
  leftHand?: WeaponInput[];
}

function toSlot(data: GameData, w: WeaponInput, renamed: string[]): WeaponSlot | null {
  if (w === null) return null;
  const o = typeof w === "string" ? { weapon: w } : w;
  const name = resolveName(data, "weapon", o.weapon);
  if (name.renamed) renamed.push(name.renamed);
  const inf = o.infusion ? resolveName(data, "infusion", o.infusion) : { name: "Standard" };
  if (inf.renamed) renamed.push(inf.renamed);
  const somber = data.weaponMeta.get(name.name)!.somber;
  return { weapon: name.name, infusion: inf.name, upgrade: somber ? 10 : 25, ...(o.ashOfWar && { ashOfWar: resolveName(data, "ash", o.ashOfWar).name }) };
}

/** The build as it is during one loadout. */
export function applyLoadout(data: GameData, build: Build, loadout: Loadout | undefined, renamed: string[] = []): Build {
  if (!loadout) return build;
  const b: Build = { ...build };
  if (loadout.talismans) {
    if (loadout.talismans.length > 4) throw new EngineError(`At most 4 talismans per loadout (got ${loadout.talismans.length}).`, "invalid-option");
    b.talismans = loadout.talismans.map((t) => {
      const x = resolveName(data, "talisman", t);
      if (x.renamed) renamed.push(x.renamed);
      return x.name;
    });
  }
  for (const hand of ["rightHand", "leftHand"] as const) {
    const ws = loadout[hand];
    if (!ws) continue;
    if (ws.length > 3) throw new EngineError(`At most 3 weapons per hand (got ${ws.length}).`, "invalid-option");
    b[hand] = ws.map((w) => toSlot(data, w, renamed));
  }
  return b;
}

export const loadoutLabel = (l: Loadout | undefined, i: number) => l?.label ?? (l ? `loadout ${i + 1}` : "as built");

/** Fighter for a loadout, with talismans counted (duel start), as every load/HP number in these tools uses. */
export function loadoutFighter(data: GameData, build: Build, loadout: Loadout | undefined, renamed: string[] = []): Fighter {
  return prepareFighter(data, applyLoadout(data, build, loadout, renamed), { scenario: "duel-start" });
}

/** Armour weight must stay strictly under this for the roll: limit% × max load − everything that isn't armour. */
export function armourLimit(f: Fighter, roll: Roll): number {
  const armourWeight = f.armour.reduce((a, p) => a + p.weight, 0);
  return (ROLL_LIMIT_PCT[roll] / 100) * f.equipLoad.max - (f.equipLoad.weight - armourWeight);
}

export const round2 = (x: number) => Math.round(x * 100) / 100;
