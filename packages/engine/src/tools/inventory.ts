// list_inventory (zer0, 2026-11-30; D23): what a player owns, deduplicated. Answers "what could replace my Nagakiba with less str?"
// with requirements from game data; the ranking itself is rank_weapons. Never a grid, slot order or swap layout (D23 keeps that out:
// layouts are the AI's job), and never one row per copy: a 495-slot inventory is ~112 KB, its unique items ~2 KB.
import { CREDIT_LINE } from "../credit.ts";
import type { GameData } from "../game-data.ts";
import { resultMeta } from "../explain/explain.ts";

export interface OwnedItem { name: string; count: number }

/** A planner export's inventory, deduplicated by name (built once at upload; see @ertc/builds inventorySummary). */
export interface InventorySummary {
  weapons: OwnedItem[];
  talismans: OwnedItem[];
  armour: { head: OwnedItem[]; body: OwnedItem[]; arms: OwnedItem[]; legs: OwnedItem[] };
}

export const INVENTORY_KINDS = ["weapons", "armour", "talismans", "all"] as const;
export type InventoryKind = (typeof INVENTORY_KINDS)[number];

export interface OwnedWeapon extends OwnedItem {
  category: string | null;
  /** Game requirements, short keys (str/dex/int/fth/arc); only the non-zero ones. */
  requirements: Partial<Record<"str" | "dex" | "int" | "fth" | "arc", number>>;
  /** Somber weapons can't be re-infused, so rank_weapons can only use them as they are. */
  somber: boolean | null;
}

export interface InventoryListing {
  weapons?: OwnedWeapon[];
  armour?: InventorySummary["armour"];
  talismans?: OwnedItem[];
  /** Names the game data doesn't know (listed, never dropped). */
  notes: string[];
  meta: ReturnType<typeof resultMeta>;
}

const REQ_KEYS: Record<string, "str" | "dex" | "int" | "fth" | "arc"> = { strength: "str", dexterity: "dex", intelligence: "int", faith: "fth", arcane: "arc" };

export function inventoryListing(data: GameData, inv: InventorySummary, kind: InventoryKind = "all"): InventoryListing {
  const notes: string[] = [];
  const out: InventoryListing = { notes, meta: resultMeta(data.patch, []) };
  if (kind === "weapons" || kind === "all") {
    out.weapons = inv.weapons.map((w) => {
      const meta = data.weaponMeta.get(w.name);
      if (!meta) notes.push(`${w.name}: not in the game data for patch ${data.patch}, so no requirements.`);
      const requirements = Object.fromEntries(
        Object.entries(meta?.requirements ?? {}).filter(([k, v]) => REQ_KEYS[k] && v > 0).map(([k, v]) => [REQ_KEYS[k]!, v]),
      ) as OwnedWeapon["requirements"];
      return { ...w, category: meta?.category ?? null, requirements, somber: meta ? meta.somber : null };
    });
  }
  if (kind === "armour" || kind === "all") out.armour = inv.armour;
  if (kind === "talismans" || kind === "all") out.talismans = inv.talismans;
  return out;
}

const counted = (i: OwnedItem) => (i.count > 1 ? `${i.name} ×${i.count}` : i.name);

export function renderInventory(r: InventoryListing, who: string): string {
  const lines: string[] = [`${who} inventory (unique items; ×n = copies owned).`];
  if (r.weapons) {
    lines.push(`Weapons (${r.weapons.length}):`);
    for (const w of r.weapons) {
      const req = Object.entries(w.requirements).map(([k, v]) => `${k} ${v}`).join(" / ") || "no requirements";
      lines.push(`  ${counted(w)} — ${w.category ?? "?"}; ${req}${w.somber ? "; somber" : ""}`);
    }
  }
  if (r.armour) {
    lines.push("Armour:");
    for (const slot of ["head", "body", "arms", "legs"] as const) lines.push(`  ${slot}: ${r.armour[slot].map(counted).join(", ") || "none"}`);
  }
  if (r.talismans) lines.push(`Talismans (${r.talismans.length}): ${r.talismans.map(counted).join(", ") || "none"}`);
  lines.push(...r.notes.map((n) => `Note: ${n}`), "", CREDIT_LINE);
  return lines.join("\n");
}
