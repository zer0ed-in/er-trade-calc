// Loose name matching for every name a user's AI may type (weapons, armour, talismans, tears, buffs, ashes, infusions, classes).
// Only an exact match after normalising (case, accents, punctuation, spacing) is accepted silently — "Misericorde" → "Miséricorde",
// "imp head lion" → "Imp Head (Lion)". Anything else fails with "did you mean …" suggestions: a wrong item is worse than an error.
import { INFUSIONS, type GameData } from "../game-data.ts";
import { isWeaponEnchant } from "../effects/effects.ts";
import { EngineError, type ArmourPiece, type Build, type PlannerEffect, type WeaponSlot } from "../types.ts";

export type ItemKind = "weapon" | "armour" | "talisman" | "tear" | "buff" | "ash" | "infusion" | "class";
export const ITEM_KINDS: readonly ItemKind[] = ["weapon", "armour", "talisman", "tear", "buff", "ash", "infusion", "class"];
export type ArmourSlot = ArmourPiece["slot"];

/** Lower case, no accents, letters and digits only, single spaces. "Erdtree's Favor +2" → "erdtrees favor 2". */
export function normaliseName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Every valid name of a kind (armour optionally limited to one slot). Built from the game data, never hand-listed. */
export function namesOf(data: GameData, kind: ItemKind, slot?: ArmourSlot): string[] {
  switch (kind) {
    case "weapon": return [...data.weaponMeta.keys()];
    case "armour": return [...data.armour.values()].filter((p) => !slot || p.slot === slot).map((p) => p.name);
    case "talisman": return [...data.talismans.keys()];
    case "tear": return [...data.goods.values()].filter((g) => g.category === "Crystal Tear").map((g) => g.name);
    // Same set buffEffects() accepts: greases, weapon-art buffs with a damage/buildup effect, and Lightning Slash.
    case "buff": {
      const out = [
        ...[...data.goods.values()].filter((g) => g.category === "Grease").map((g) => g.name),
        ...[...data.weaponArts.values()].filter((a) => a.effects.some((e) => e.attribute.endsWith("Attack Power") || e.attribute.endsWith("Buildup"))).map((a) => a.name),
      ];
      return out.includes("Lightning Slash") ? out : [...out, "Lightning Slash"];
    }
    case "ash": return Object.keys(data.raw.ashCompat.ashes);
    case "infusion": return [...INFUSIONS];
    case "class": return [...data.classes.keys()];
  }
}

function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

/**
 * Similarity 0–1 between a query and a name (both normalised): best of whole-string edit similarity and the share of query
 * words found in the name (each word matched by prefix or a small typo). Used only to rank suggestions, never to auto-pick.
 */
export function similarity(query: string, name: string): number {
  if (!query || !name) return 0;
  if (name.includes(query)) return 0.9 + 0.1 * (query.length / name.length);
  const whole = 1 - levenshtein(query, name) / Math.max(query.length, name.length);
  const qWords = query.split(" ");
  const nWords = name.split(" ");
  const wordHit = (w: string) => nWords.some((n) => n.startsWith(w) || w.startsWith(n) || (w.length > 3 && levenshtein(w, n) <= Math.floor(w.length / 4)));
  const words = qWords.filter(wordHit).length / qWords.length;
  return Math.max(whole, 0.85 * words);
}

export function suggest(data: GameData, kind: ItemKind, input: string, limit = 5, slot?: ArmourSlot): string[] {
  const q = normaliseName(input);
  return namesOf(data, kind, slot)
    .map((n) => ({ n, s: similarity(q, normaliseName(n)) }))
    .filter((x) => x.s >= 0.45)
    .sort((a, b) => b.s - a.s || a.n.length - b.n.length)
    .slice(0, limit)
    .map((x) => x.n);
}

export interface Resolved {
  name: string;
  /** Set when the input wasn't the exact game name, e.g. "Misericorde → Miséricorde". */
  renamed?: string;
}

/** Exact game name for `input`, or an EngineError listing suggestions. */
export function resolveName(data: GameData, kind: ItemKind, input: string, slot?: ArmourSlot): Resolved {
  const names = namesOf(data, kind, slot);
  if (names.includes(input)) return { name: input };
  const q = normaliseName(input);
  const hits = names.filter((n) => normaliseName(n) === q);
  if (hits.length === 1) return { name: hits[0]!, renamed: `${input} → ${hits[0]}` };
  const what = kind === "armour" && slot ? `${slot} armour` : kind;
  if (hits.length > 1) throw new EngineError(`"${input}" matches several ${what} names: ${hits.join(", ")}. Use one exactly.`, "ambiguous-name");
  // A piece of armour in another slot is a common mistake: say so.
  if (kind === "armour" && slot) {
    const elsewhere = namesOf(data, "armour").find((n) => normaliseName(n) === q);
    if (elsewhere) throw new EngineError(`${elsewhere} is ${data.armour.get(elsewhere)!.slot} armour, not ${slot}.`, "invalid-build");
  }
  const s = suggest(data, kind, input, 5, slot);
  throw new EngineError(`Unknown ${what}: "${input}".${s.length ? ` Did you mean: ${s.join(", ")}?` : ` Use find_item to search ${kind} names.`}`, "unknown-name");
}

/** Every name in a build replaced by its exact game name. Returns the renames so tools can report them. */
export function normaliseBuild(data: GameData, build: Build): { build: Build; renamed: string[] } {
  const renamed: string[] = [];
  const r = (kind: ItemKind, n: string, slot?: ArmourSlot) => {
    const x = resolveName(data, kind, n, slot);
    if (x.renamed) renamed.push(x.renamed);
    return x.name;
  };
  const slotOf = (s: WeaponSlot | null): WeaponSlot | null =>
    s && { ...s, weapon: r("weapon", s.weapon), infusion: r("infusion", s.infusion), ...(s.ashOfWar ? { ashOfWar: r("ash", s.ashOfWar) } : {}) };
  const armour: Build["armour"] = {};
  for (const slot of ["head", "body", "arms", "legs"] as const) {
    const n = build.armour[slot];
    armour[slot] = n ? r("armour", n, slot) : null;
  }
  const out: Build = {
    ...build,
    class: r("class", build.class),
    rightHand: build.rightHand.map(slotOf),
    ...(build.leftHand && { leftHand: build.leftHand.map(slotOf) }),
    armour,
    talismans: build.talismans.map((t) => r("talisman", t)),
    ...(build.tears && { tears: build.tears.map((t) => r("tear", t)) }),
    buffs: build.buffs.map((b) => r("buff", b)),
  };
  return { build: out, renamed };
}

// ---- find_item -------------------------------------------------------------------------------------

const pct = (cut: number) => Math.round(1000 * 100 * (1 - cut)) / 1000;
const effectText = (e: PlannerEffect) =>
  `${e.attribute} ${e.model === "multiplicative" ? `×${e.value_pvp || e.value}` : `${(e.value_pvp || e.value) > 0 ? "+" : ""}${e.value_pvp || e.value}`}${e.conditions?.length ? ` (when: ${e.conditions.join(", ")})` : ""}${e.type === "negative" ? " [negative]" : ""}`;

export interface ItemInfo {
  kind: ItemKind;
  name: string;
  details: Record<string, unknown>;
}

export function itemInfo(data: GameData, kind: ItemKind, name: string): ItemInfo {
  switch (kind) {
    case "weapon": {
      const w = data.weaponMeta.get(name)!;
      const compat = data.raw.ashCompat.weapons[name];
      return { kind, name, details: {
        category: w.category, weight: w.weight, requirements: w.requirements, somber: w.somber, upgrade: w.somber ? 10 : 25,
        infusable: data.arWeapons.has(`${name}|0`), buffable: w.isBuffable, ashOfWarAllowed: w.allowAshOfWar, attackTypes: w.attackAttributes,
        ...(compat && { compatibleAshes: Object.keys(compat.ashes).length }),
      } };
    }
    case "armour": {
      const p = data.armour.get(name)!;
      return { kind, name, details: {
        slot: p.slot, weight: p.weight, poise: p.poise,
        negationPct: Object.fromEntries(Object.entries(p.cutRate).map(([k, v]) => [k, pct(v)])),
        resistances: p.resistances, effects: p.effects.map(effectText),
      } };
    }
    case "talisman": {
      const t = data.talismans.get(name)!;
      return { kind, name, details: { weight: t.weight ?? 0, effects: t.effects.map(effectText), ...(t.conflicts?.length && { conflictsWith: t.conflicts }) } };
    }
    case "tear": return { kind, name, details: { effects: data.goods.get(name)!.effects.map(effectText) } };
    case "buff": {
      const g = data.goods.get(name);
      const a = data.weaponArts.get(name);
      const fx = g?.effects ?? a?.effects.filter((e) => e.attribute.endsWith("Attack Power") || e.attribute.endsWith("Buildup")) ?? [];
      return { kind, name, details: { source: g ? "grease" : "weapon skill", weaponEnchant: isWeaponEnchant(data, name), effects: fx.map(effectText) } };
    }
    case "ash": {
      const a = data.raw.ashCompat.ashes[name]!;
      return { kind, name, details: { defaultInfusion: a.default_affinity, infusions: a.affinities, weaponClasses: a.weapon_classes, usableFromOffHand: a.usable_from_off_hand } };
    }
    case "infusion": return { kind, name, details: {} };
    case "class": {
      const c = data.classes.get(name)!;
      return { kind, name, details: { level: c.level, baseStats: c.base } };
    }
  }
}

export interface FindItemResult {
  query: string;
  /** Present when the query is exactly one name (after normalising). */
  exact?: ItemInfo;
  matches: ItemInfo[];
}

/**
 * Search names of one kind or all kinds. An exact (normalised) match returns that item; otherwise items whose name contains the
 * query come first (e.g. "solitude" → every Solitude piece), then close spellings.
 */
export function findItem(data: GameData, query: string, opts: { kind?: ItemKind; slot?: ArmourSlot; limit?: number } = {}): FindItemResult {
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  const q = normaliseName(query);
  if (!q) throw new EngineError("Give a name or part of a name to search for.", "invalid-option");
  const kinds = opts.kind ? [opts.kind] : ITEM_KINDS;
  const scored: { kind: ItemKind; name: string; s: number }[] = [];
  for (const kind of kinds) for (const name of namesOf(data, kind, kind === "armour" ? opts.slot : undefined)) {
    const s = similarity(q, normaliseName(name));
    if (s >= 0.45) scored.push({ kind, name, s });
  }
  scored.sort((a, b) => b.s - a.s || a.name.length - b.name.length || a.name.localeCompare(b.name));
  const exact = scored.filter((x) => normaliseName(x.name) === q);
  return {
    query,
    ...(exact.length === 1 && { exact: itemInfo(data, exact[0]!.kind, exact[0]!.name) }),
    matches: scored.slice(0, limit).map((x) => itemInfo(data, x.kind, x.name)),
  };
}
