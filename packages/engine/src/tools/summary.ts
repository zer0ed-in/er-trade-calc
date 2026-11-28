// build_summary: what the planner's Overview shows, per loadout — HP, FP, stamina, equip load and roll, poise, defence, armour
// negation, resistances, attack rating per weapon slot, unmet requirements and ladder legality. One engine pass per loadout.
import { weaponAr } from "../ar/weapon-ar.ts";
import { unconditionalMultiplier } from "../effects/effects.ts";
import { footer, resultMeta } from "../explain/explain.ts";
import type { GameData } from "../game-data.ts";
import { checkLegality, psnOnlyNote, runeLevelRule, type LadderRuleset } from "../legality/ladder.ts";
import { baseMaxStamina } from "../stats/stats.ts";
import { resistances } from "../stats/status.ts";
import { STAT_KEYS, type Build, type NegationType, type PerType, type ResultMeta, type Stats } from "../types.ts";
import { unmetRequirements } from "./edit.ts";
import { armourLimit, loadoutFighter, loadoutLabel, round2, type Loadout } from "./loadout.ts";
import { normaliseBuild } from "./names.ts";

export interface WeaponArLine {
  hand: "right" | "left";
  slot: number;
  weapon: string;
  infusion: string;
  ashOfWar?: string;
  /** Total AR as the planner shows it (floor of the sum of damage types). */
  ar1h: number;
  ar2h: number;
  byType1h: PerType;
  status: Record<string, number>;
  error?: string;
}

export interface LoadoutSummary {
  label: string;
  talismans: string[];
  runeLevel: number;
  stats: Stats;
  /** Stats after equipment bonuses (what HP, AR and defence use). */
  effectiveStats: Stats;
  maxHp: number;
  maxFp: number;
  maxStamina: number;
  equipLoad: { weight: number; max: number; percent: number; roll: string; armourWeight: number; armourLimitMedium: number; spareMedium: number };
  poise: { armour: number; total: number; multipliers: string[] };
  defence: PerType;
  /** Armour damage negation %, per type (talisman absorption not included). */
  negationPct: Record<NegationType, number>;
  resistances: Record<"immunity" | "robustness" | "focus" | "vitality", number>;
  attackRating: WeaponArLine[];
  unmetRequirements: string[];
  legality: { legal: boolean; violations: string[]; notes: string[] };
}

export interface SummaryResult {
  build: Build;
  armour: Build["armour"];
  loadouts: LoadoutSummary[];
  renamed: string[];
  meta: ResultMeta;
}

const negationPct = (cut: number) => Math.round(1e5 * (1 - cut)) / 1e3;

export function buildSummary(data: GameData, ruleset: LadderRuleset, input: Build, loadouts?: Loadout[]): SummaryResult {
  const { build, renamed } = normaliseBuild(data, input);
  const list: (Loadout | undefined)[] = loadouts?.length ? loadouts : [undefined];
  const out = list.map((l, i): LoadoutSummary => {
    const f = loadoutFighter(data, build, l, renamed);
    const res = resistances(data, f.stats, f.armour, f.effects);
    const armourWeight = f.armour.reduce((a, p) => a + p.weight, 0);
    const ar: WeaponArLine[] = [];
    for (const [hand, slots] of [["right", f.build.rightHand], ["left", f.build.leftHand ?? []]] as const) {
      slots.forEach((s, idx) => {
        if (!s) return;
        const base = { hand, slot: idx + 1, weapon: s.weapon, infusion: s.infusion, ...(s.ashOfWar && { ashOfWar: s.ashOfWar }) };
        try {
          const one = weaponAr(data, s, f.stats, { twoHanded: false, disableTwoHandBonus: false });
          const two = weaponAr(data, s, f.stats, { twoHanded: true, disableTwoHandBonus: false });
          const total = (p: PerType) => Math.floor(Object.values(p).reduce((a, x) => a + x, 0));
          ar.push({ ...base, ar1h: total(one.ar), ar2h: total(two.ar), byType1h: Object.fromEntries(Object.entries(one.ar).map(([k, v]) => [k, Math.floor(v)])) as PerType, status: one.status });
        } catch (e) {
          ar.push({ ...base, ar1h: 0, ar2h: 0, byType1h: { physical: 0, magic: 0, fire: 0, lightning: 0, holy: 0 }, status: {}, error: (e as Error).message });
        }
      });
    }
    const leg = checkLegality(ruleset, { data, fighter: f });
    return {
      label: loadoutLabel(l, i),
      talismans: f.build.talismans,
      runeLevel: f.rl,
      stats: f.build.stats,
      effectiveStats: f.stats,
      maxHp: f.maxHp,
      maxFp: f.maxFp,
      maxStamina: Math.floor(baseMaxStamina(data, f.stats) * unconditionalMultiplier(f.effects, "Maximum Stamina").value),
      equipLoad: {
        weight: round2(f.equipLoad.weight), max: round2(f.equipLoad.max), percent: round2(f.equipLoad.percent), roll: f.equipLoad.roll,
        armourWeight: round2(armourWeight), armourLimitMedium: round2(armourLimit(f, "Medium")), spareMedium: round2(0.7 * f.equipLoad.max - f.equipLoad.weight),
      },
      poise: { armour: f.poise.armour, total: Math.round(f.poise.total * 100) / 100, multipliers: f.poise.sources },
      defence: f.defence.total,
      negationPct: Object.fromEntries(Object.entries(f.cutRates).map(([k, v]) => [k, negationPct(v)])) as Record<NegationType, number>,
      resistances: res.values,
      attackRating: ar,
      unmetRequirements: unmetRequirements(data, f.build, f.stats),
      legality: { legal: leg.legal, violations: [...leg.violations.map((v) => `${v.rule}: ${v.detail}`), ...(!leg.runeLevel.ok ? [`rune level ${leg.runeLevel.actual}, needs ${runeLevelRule(leg.runeLevel)}`] : [])], notes: psnOnlyNote(leg.runeLevel) },
    };
  });
  return { build, armour: build.armour, loadouts: out, renamed: [...new Set(renamed)], meta: resultMeta(data.patch, []) };
}

export function renderSummary(r: SummaryResult): string {
  const a = r.armour;
  const lines = [
    ...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []),
    `${r.build.name ?? "Build"} — ${r.build.class}; armour: ${[a.head, a.body, a.arms, a.legs].map((x) => x ?? "none").join(" / ")}`,
  ];
  for (const s of r.loadouts) {
    const st = s.stats, eff = s.effectiveStats;
    const statLine = STAT_KEYS.map((k) => `${k} ${st[k]}${eff[k] !== st[k] ? ` (${eff[k]})` : ""}`).join(", ");
    lines.push(
      "",
      `[${s.label}] talismans: ${s.talismans.join(", ") || "none"}`,
      `  RL ${s.runeLevel}: ${statLine}`,
      `  HP ${s.maxHp}, FP ${s.maxFp}, stamina ${s.maxStamina}`,
      `  Equip load ${s.equipLoad.weight} / ${s.equipLoad.max} = ${s.equipLoad.percent}% (${s.equipLoad.roll}); armour ${s.equipLoad.armourWeight}, must stay under ${s.equipLoad.armourLimitMedium} for medium roll (spare ${s.equipLoad.spareMedium})`,
      `  Poise ${s.poise.armour}${s.poise.total !== s.poise.armour ? ` → ${s.poise.total} with ${s.poise.multipliers.join(", ")}` : ""}`,
      `  Defence: ${Object.entries(s.defence).map(([k, v]) => `${k} ${v}`).join(", ")}`,
      `  Negation %: ${Object.entries(s.negationPct).map(([k, v]) => `${k} ${v}`).join(", ")}`,
      `  Resistances: ${Object.entries(s.resistances).map(([k, v]) => `${k} ${v}`).join(", ")}`,
      `  Attack rating (1H / 2H): ${s.attackRating.map((w) => `${w.hand[0]!.toUpperCase()}${w.slot} ${w.infusion === "Standard" ? "" : w.infusion + " "}${w.weapon} ${w.error ? `(${w.error})` : `${w.ar1h} / ${w.ar2h}`}`).join("; ") || "no weapons"}`,
      ...(s.unmetRequirements.length ? [`  Requirements not met: ${s.unmetRequirements.join("; ")}`] : []),
      `  Ladder: ${s.legality.legal ? `legal${s.legality.notes.length ? ` — ${s.legality.notes.join("; ")}` : ""}` : `NOT legal — ${s.legality.violations.join("; ")}`}`,
    );
  }
  return [...lines, "", ...footer(r.meta)].join("\n");
}
