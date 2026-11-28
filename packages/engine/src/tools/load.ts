// load_planner: equip-load answers across a build's loadouts — the armour weight limit for a roll, how much weapon weight still fits,
// and the lowest endurance that keeps every loadout in the roll (points it frees for other stats).
import { footer, resultMeta } from "../explain/explain.ts";
import type { GameData } from "../game-data.ts";
import { runeLevel } from "../stats/stats.ts";
import { EngineError, type Build, type ResultMeta } from "../types.ts";
import { armourLimit, loadoutFighter, loadoutLabel, round2, ROLL_LIMIT_PCT, type Loadout, type Roll } from "./loadout.ts";
import { normaliseBuild } from "./names.ts";

export interface LoadoutLoad {
  label: string;
  talismans: string[];
  weapons: string[];
  maxLoad: number;
  weight: number;
  percent: number;
  roll: string;
  armourWeight: number;
  /** Armour must weigh strictly less than this for the target roll. */
  armourLimit: number;
  /** Weapons (all equipped, both hands) must weigh strictly less than this with the current armour and talismans. */
  weaponLimit: number;
  weaponWeight: number;
  /** Positive = room left before the roll changes; negative = over. */
  spare: number;
  fits: boolean;
}

export interface LoadPlan {
  targetRoll: Roll;
  endurance: number;
  loadouts: LoadoutLoad[];
  /** The loadout that sets the armour limit, and the limit itself. */
  tightest: { label: string; armourLimit: number };
  /** Lowest endurance (other stats unchanged) at which every loadout is in the target roll; null if even 99 isn't enough. */
  minEndurance: number | null;
  /** Endurance points freed (positive) or needed (negative) compared with now. */
  endurancePointsSpare: number | null;
  /** Ladder bans light load (≤ 30%): loadouts that would be light. */
  lightLoadWarnings: string[];
  renamed: string[];
  meta: ResultMeta;
}

export function planLoad(data: GameData, input: Build, opts: { loadouts?: Loadout[]; targetRoll?: Roll } = {}): LoadPlan {
  const { build, renamed } = normaliseBuild(data, input);
  runeLevel(data, build); // rejects stats below the class base before anything else
  const roll = opts.targetRoll ?? "Medium";
  if (!(roll in ROLL_LIMIT_PCT)) throw new EngineError(`Roll must be Light, Medium or Heavy (got ${roll}).`, "invalid-option");
  const list: (Loadout | undefined)[] = opts.loadouts?.length ? opts.loadouts : [undefined];
  const limitPct = ROLL_LIMIT_PCT[roll];

  const rows = list.map((l, i): LoadoutLoad => {
    const f = loadoutFighter(data, build, l, renamed);
    const armourWeight = f.armour.reduce((a, p) => a + p.weight, 0);
    const weapons = [...f.build.rightHand, ...(f.build.leftHand ?? [])].filter((s) => s !== null).map((s) => s!.weapon);
    const weaponWeight = weapons.reduce((a, w) => a + data.weaponMeta.get(w)!.weight, 0);
    const budget = (limitPct / 100) * f.equipLoad.max;
    return {
      label: loadoutLabel(l, i),
      talismans: f.build.talismans,
      weapons,
      maxLoad: round2(f.equipLoad.max),
      weight: round2(f.equipLoad.weight),
      percent: round2(f.equipLoad.percent),
      roll: f.equipLoad.roll,
      armourWeight: round2(armourWeight),
      armourLimit: round2(armourLimit(f, roll)),
      weaponLimit: round2(budget - (f.equipLoad.weight - weaponWeight)),
      weaponWeight: round2(weaponWeight),
      spare: round2(budget - f.equipLoad.weight),
      fits: f.equipLoad.percent < limitPct,
    };
  });
  const tight = rows.reduce((a, b) => (b.armourLimit < a.armourLimit ? b : a));

  // Lowest endurance where every loadout fits. Exact: each try is a full engine pass (equipment endurance bonuses included).
  const cls = data.classes.get(build.class)!;
  let minEnd: number | null = null;
  for (let end = cls.base.end; end <= 99; end++) {
    const b = { ...build, stats: { ...build.stats, end } };
    if (list.every((l) => loadoutFighter(data, b, l).equipLoad.percent < limitPct)) { minEnd = end; break; }
  }
  const light = rows.filter((r) => r.percent <= ROLL_LIMIT_PCT.Light).map((r) => `${r.label} is ${r.percent}% — light load (≤ 30%) is banned on the ladder`);
  return {
    targetRoll: roll,
    endurance: build.stats.end,
    loadouts: rows,
    tightest: { label: tight.label, armourLimit: tight.armourLimit },
    minEndurance: minEnd,
    endurancePointsSpare: minEnd === null ? null : build.stats.end - minEnd,
    lightLoadWarnings: light,
    renamed: [...new Set(renamed)],
    meta: resultMeta(data.patch, []),
  };
}

export function renderLoadPlan(p: LoadPlan): string {
  const lines = [
    ...(p.renamed.length ? [`Names matched: ${p.renamed.join("; ")}`] : []),
    `Target: ${p.targetRoll} roll (under ${ROLL_LIMIT_PCT[p.targetRoll]}%). Endurance ${p.endurance}.`,
  ];
  for (const r of p.loadouts) {
    lines.push(
      `[${r.label}] ${r.weight} / ${r.maxLoad} = ${r.percent}% (${r.roll}) ${r.fits ? "✓" : "✗ over"}; talismans: ${r.talismans.join(", ") || "none"}; weapons: ${r.weapons.join(", ") || "none"}`,
      `   armour ${r.armourWeight}, limit under ${r.armourLimit}; weapons ${r.weaponWeight}, limit under ${r.weaponLimit}; spare ${r.spare}`,
    );
  }
  lines.push(`Tightest loadout: ${p.tightest.label} — armour must weigh under ${p.tightest.armourLimit}.`);
  lines.push(
    p.minEndurance === null
      ? "No endurance up to 99 fits every loadout."
      : `Lowest endurance that fits every loadout: ${p.minEndurance} (${p.endurancePointsSpare! >= 0 ? `${p.endurancePointsSpare} point(s) free for other stats` : `${-p.endurancePointsSpare!} more needed`}).`,
  );
  lines.push(...p.lightLoadWarnings);
  return [...lines, "", ...footer(p.meta)].join("\n");
}
