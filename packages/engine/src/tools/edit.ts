// edit_build: plain-language changes to a build ("vig −2, dex +2", "helm = Imp Head (Lion)", "Crimson → Millicent's") without the
// user's AI editing planner JSON by hand. Returns the changed build in the neutral form, which every tool accepts and which is far
// smaller than a planner export, plus what changed and anything that now looks wrong (requirements, ladder rules).
import { resolveArWeapon } from "../ar/weapon-ar.ts";
import { prepareFighter } from "../duel/fighter.ts";
import type { GameData } from "../game-data.ts";
import { checkLegality, runeLevelRule, type LadderRuleset } from "../legality/ladder.ts";
import { runeLevel } from "../stats/stats.ts";
import { EngineError, STAT_KEYS, type Build, type StatKey, type Stats, type WeaponSlot } from "../types.ts";
import { normaliseBuild, resolveName, type ArmourSlot } from "./names.ts";

export interface WeaponEdit {
  hand: "right" | "left";
  /** 1–3. */
  slot: number;
  /** New weapon, or null to empty the slot. Omit to keep the weapon and change only infusion/ash. */
  weapon?: string | null;
  infusion?: string;
  /** New ash of war, or null for the weapon's own skill. */
  ashOfWar?: string | null;
}

export interface BuildEdits {
  name?: string;
  class?: string;
  /** Set stats to these values. */
  setStats?: Partial<Stats>;
  /** Add to stats (negative to remove), e.g. { vig: -2, dex: 2 }. Applied after setStats. */
  addStats?: Partial<Stats>;
  /** Armour by slot; null removes the piece. */
  armour?: Partial<Record<ArmourSlot, string | null>>;
  weapons?: WeaponEdit[];
  /** Replace all talismans (max 4). */
  talismans?: string[];
  /** Swap one talisman for another, e.g. { from: "Crimson Amber Medallion +3", to: "Millicent's Prosthesis" }; to null removes it. */
  swapTalismans?: { from: string; to: string | null }[];
  tears?: string[];
  buffs?: string[];
}

export interface EditResult {
  build: Build;
  changes: string[];
  runeLevel: { before: number; after: number };
  /** Things that look wrong after the edit (weapon requirements, ladder rules). The build is still returned. */
  warnings: string[];
  renamed: string[];
}

function setWeapon(data: GameData, b: Build, e: WeaponEdit, changes: string[], renamed: string[]) {
  if (!Number.isInteger(e.slot) || e.slot < 1 || e.slot > 3) throw new EngineError(`Weapon slot must be 1, 2 or 3 (got ${e.slot}).`, "invalid-option");
  const list = (e.hand === "right" ? b.rightHand : (b.leftHand ??= [])) as (WeaponSlot | null)[];
  while (list.length < e.slot) list.push(null);
  const i = e.slot - 1;
  const where = `${e.hand} hand ${e.slot}`;
  const r = (kind: "weapon" | "infusion" | "ash", n: string) => {
    const x = resolveName(data, kind, n);
    if (x.renamed) renamed.push(x.renamed);
    return x.name;
  };
  if (e.weapon === null) {
    if (list[i]) changes.push(`${where}: removed ${list[i]!.weapon}`);
    list[i] = null;
    return;
  }
  const old = list[i];
  const weapon = e.weapon !== undefined ? r("weapon", e.weapon) : old?.weapon;
  if (!weapon) throw new EngineError(`${where} is empty: give a weapon to put there.`, "invalid-option");
  const sameWeapon = old?.weapon === weapon;
  const infusion = e.infusion !== undefined ? r("infusion", e.infusion) : sameWeapon ? old!.infusion : "Standard";
  const ash = e.ashOfWar === null ? undefined : e.ashOfWar !== undefined ? r("ash", e.ashOfWar) : sameWeapon ? old!.ashOfWar : undefined;
  const meta = data.weaponMeta.get(weapon)!;
  const slot: WeaponSlot = { weapon, infusion, upgrade: meta.somber ? 10 : 25, ...(ash && { ashOfWar: ash }) };
  resolveArWeapon(data, slot); // throws if this weapon can't take the infusion
  if (ash) {
    const allowed = data.raw.ashCompat.weapons[weapon]?.ashes[ash];
    if (!allowed) throw new EngineError(`${ash} can't go on ${weapon}.`, "illegal-ash");
    if (!allowed.includes(infusion)) throw new EngineError(`${ash} on ${weapon} allows ${allowed.join(", ")}, not ${infusion}.`, "illegal-ash");
  }
  list[i] = slot;
  const desc = (s: WeaponSlot) => `${s.infusion === "Standard" ? "" : `${s.infusion} `}${s.weapon}${s.ashOfWar ? ` (${s.ashOfWar})` : ""}`;
  changes.push(`${where}: ${old ? `${desc(old)} → ` : ""}${desc(slot)}`);
}

/** Weapon requirements not met one-handed (stats include equipment bonuses, as in the game). Two-handing gives ×1.5 strength. */
export function unmetRequirements(data: GameData, build: Build, stats: Stats): string[] {
  const key: Record<string, StatKey> = { strength: "str", dexterity: "dex", intelligence: "int", faith: "fth", arcane: "arc" };
  const out: string[] = [];
  for (const s of [...build.rightHand, ...(build.leftHand ?? [])]) {
    if (!s) continue;
    const req = data.weaponMeta.get(s.weapon)?.requirements ?? {};
    const miss = Object.entries(req).filter(([k, v]) => v > stats[key[k]!]).map(([k, v]) => `${k} ${v} (have ${stats[key[k]!]})`);
    if (!miss.length) continue;
    const strOnly = miss.length === 1 && req.strength !== undefined && req.strength > stats.str && Math.floor(stats.str * 1.5) >= req.strength;
    out.push(`${s.weapon} needs ${miss.join(", ")}${strOnly ? " — met when two-handed" : ""}`);
  }
  return out;
}

export function editBuild(data: GameData, ruleset: LadderRuleset, input: Build, edits: BuildEdits): EditResult {
  const { build: start, renamed } = normaliseBuild(data, input);
  const before = runeLevel(data, start);
  const b: Build = structuredClone(start);
  const changes: string[] = [];
  const r = (kind: "talisman" | "tear" | "buff" | "class" | "armour", n: string, slot?: ArmourSlot) => {
    const x = resolveName(data, kind, n, slot);
    if (x.renamed) renamed.push(x.renamed);
    return x.name;
  };

  if (edits.name !== undefined) b.name = edits.name;
  if (edits.class !== undefined) {
    b.class = r("class", edits.class);
    if (b.class !== start.class) changes.push(`class: ${start.class} → ${b.class}`);
  }
  for (const k of STAT_KEYS) {
    const v0 = b.stats[k];
    if (edits.setStats?.[k] !== undefined) b.stats[k] = edits.setStats[k]!;
    if (edits.addStats?.[k] !== undefined) b.stats[k] += edits.addStats[k]!;
    if (b.stats[k] !== v0) changes.push(`${k}: ${v0} → ${b.stats[k]}`);
  }
  for (const [slot, name] of Object.entries(edits.armour ?? {}) as [ArmourSlot, string | null][]) {
    const old = b.armour[slot] ?? null;
    b.armour[slot] = name === null ? null : r("armour", name, slot);
    if (old !== b.armour[slot]) changes.push(`${slot}: ${old ?? "none"} → ${b.armour[slot] ?? "none"}`);
  }
  for (const w of edits.weapons ?? []) setWeapon(data, b, w, changes, renamed);
  if (edits.talismans) {
    b.talismans = edits.talismans.map((t) => r("talisman", t));
    changes.push(`talismans: ${start.talismans.join(", ") || "none"} → ${b.talismans.join(", ") || "none"}`);
  }
  for (const s of edits.swapTalismans ?? []) {
    const from = r("talisman", s.from);
    const i = b.talismans.indexOf(from);
    if (i < 0) throw new EngineError(`${from} isn't equipped (talismans: ${b.talismans.join(", ") || "none"}).`, "invalid-option");
    if (s.to === null) b.talismans.splice(i, 1);
    else b.talismans[i] = r("talisman", s.to);
    changes.push(`talisman: ${from} → ${s.to === null ? "removed" : b.talismans[i]}`);
  }
  if (b.talismans.length > 4) throw new EngineError(`At most 4 talismans (got ${b.talismans.length}).`, "invalid-build");
  if (new Set(b.talismans).size !== b.talismans.length) throw new EngineError("The same talisman is equipped twice.", "invalid-build");
  if (edits.tears) {
    b.tears = edits.tears.map((t) => r("tear", t));
    changes.push(`tears: ${(start.tears ?? []).join(", ") || "none"} → ${b.tears.join(", ") || "none"}`);
  }
  if (edits.buffs) {
    b.buffs = edits.buffs.map((t) => r("buff", t));
    changes.push(`buffs: ${start.buffs.join(", ") || "none"} → ${b.buffs.join(", ") || "none"}`);
  }

  const after = runeLevel(data, b); // also rejects stats below the class base
  // Checks run with talismans on (duel start), the way the build is used.
  const f = prepareFighter(data, b, { scenario: "duel-start" });
  const legality = checkLegality(ruleset, { data, fighter: f });
  const warnings = [
    ...unmetRequirements(data, b, f.stats),
    ...legality.violations.map((v) => `ladder: ${v.rule} — ${v.detail}`),
    ...(!legality.runeLevel.ok ? [`ladder: rune level is ${after}, the ruleset needs ${runeLevelRule(legality.runeLevel)}`] : []),
  ];
  return { build: b, changes, runeLevel: { before, after }, warnings, renamed: [...new Set(renamed)] };
}
