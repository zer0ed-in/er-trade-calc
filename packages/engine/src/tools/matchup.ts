// Matchup tools: matchup_report (key attacks both ways), what_if (a build change's effect on a matchup), armour_vs_opponent
// (real damage taken per armour set), status_procs (attacks to proc bleed/frost/…, with drain between attacks).
// All damage, poise and hits-to-kill numbers come from the existing engine (computeAttack, hitsToKill); this file only picks
// attacks, loops and lines results up.
import type { AssumptionId } from "../assumptions.ts";
import { attacksForSlot, pairedL1Choices, resolveAttack, skillSupport, type AttackChoice, type Hand } from "../attacks/attacks.ts";
import { computeAttack } from "../duel/attack-result.ts";
import { prepareFighter, type Fighter } from "../duel/fighter.ts";
import { hitsToKill } from "../duel/htk.ts";
import type { ScenarioName } from "../effects/effects.ts";
import { footer, resultMeta } from "../explain/explain.ts";
import type { GameData } from "../game-data.ts";
import { NEUTRAL_SITUATION } from "../hit/hit.ts";
import { computeTrade } from "../interaction/trade.ts";
import { checkLegality, type LadderRuleset } from "../legality/ladder.ts";
import { procDamage, resistances, STATUS_RESISTANCE } from "../stats/status.ts";
import { EngineError, type Build, type ResultMeta } from "../types.ts";
import { editBuild, type BuildEdits } from "./edit.ts";
import { applyLoadout, type Loadout } from "./loadout.ts";
import { normaliseBuild, resolveName, type ArmourSlot } from "./names.ts";

/** Weapons whose R1/R2 are spells: spells aren't supported, so they're skipped when picking default attacks. */
const CASTING = new Set(["Sacred Seal", "Glintstone Staff"]);
/** Attacks a matchup report covers by default (those the weapon has), plus the weapon's skill. */
const KEY_ATTACKS = ["1h R1 1", "1h R2 1 Release", "1h Running R1", "1h Rolling R1", "1h Jumping R1", "2h R1 1", "2h R2 1 Release", "2h Running R1", "2h Jumping R1"];

export interface SideSetup {
  build: Build;
  loadout?: Loadout;
}

export interface MatchupOptions {
  /** Attacks for side A / B. Default: the key attacks of the first right-hand weapon that isn't a seal or staff. */
  attacksA?: AttackChoice[];
  attacksB?: AttackChoice[];
  /** Default duel-start: full HP, talismans and tears on (Ritual Sword/Shield active until HP drops). */
  scenario?: ScenarioName;
}

export interface AttackRow {
  attack: string;
  weapon: string;
  hand: Hand;
  slot: number;
  /** Power-stance attacks: the pair used, e.g. "right 1 Treespear + left 3 Treespear". */
  pairedWith?: string;
  /** First attack's damage (all landed hits), or null if unknown / failed. */
  damage: number | null;
  hits: number;
  poiseDamageFirstHit: number;
  poiseDamage: number;
  /** First hit's poise damage ≥ the defender's poise. */
  staggersOnFirstHit: boolean;
  attacksToKill: number | null;
  status: { status: string; buildupPerAttack: number; resistance: number; attacksToProc: number | null }[];
  error?: string;
}

/**
 * The weapon slot default attacks come from (first right-hand weapon that isn't a seal/staff and whose attacks resolve), and its
 * key attacks. A slot whose ash the game doesn't allow is skipped here, so one bad slot doesn't block the whole report; it still
 * errors when its own attacks are asked for.
 */
export function keyAttacks(data: GameData, build: Build): AttackChoice[] {
  for (const hand of ["right", "left"] as const) {
    const slots = (hand === "right" ? build.rightHand : build.leftHand) ?? [];
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (!slot || CASTING.has(data.weaponMeta.get(slot.weapon)?.category ?? "")) continue;
      let entries;
      try {
        entries = attacksForSlot(data, slot, hand, false);
        if (hand === "right" && slot.ashOfWar) skillSupport(data, slot); // throws for an ash the game doesn't allow
      } catch (e) {
        if (e instanceof EngineError) continue;
        throw e;
      }
      const names = new Set(entries.map((a) => a.name));
      const skill = hand === "right" ? entries.find((a) => a.type === "WeaponSkill")?.name : undefined;
      const picks = [...KEY_ATTACKS.filter((n) => names.has(n)), ...(skill ? [skill] : [])];
      // Power stance too, when the build has a pair (zer0, 2026-11-30): it was never in the default rows.
      if (picks.length) return [...picks.map((attack) => ({ attack, hand, slot: i })), ...pairedL1Choices(data, build)];
    }
  }
  throw new EngineError("The build has no weapon to attack with (seals and staves aren't supported).", "invalid-build");
}

function fighterFor(data: GameData, side: SideSetup, scenario: ScenarioName, label: string, renamed: string[]): Fighter {
  const { build, renamed: r } = normaliseBuild(data, side.build);
  renamed.push(...r);
  return prepareFighter(data, applyLoadout(data, build, side.loadout, renamed), { scenario }, build.name ?? label);
}

export function attackRows(data: GameData, attacker: Fighter, defender: Fighter, choices: AttackChoice[], assumptions: Set<AssumptionId>): AttackRow[] {
  return choices.map((c) => {
    const base = { attack: c.attack, weapon: "", hand: (c.hand ?? "right") as Hand, slot: (c.slot ?? 0) + 1 };
    try {
      const atk = resolveAttack(data, attacker.build, c);
      const r = computeAttack(data, attacker, atk, defender, NEUTRAL_SITUATION);
      const htk = hitsToKill(data, attacker, atk, defender);
      r.assumptionsUsed.forEach((a) => assumptions.add(a));
      htk.assumptionsUsed.forEach((a) => assumptions.add(a));
      const first = atk.hits[0]?.poiseDamage ?? 0;
      return {
        ...base,
        weapon: atk.slot.weapon,
        hand: atk.hand,
        slot: atk.slotIndex + 1,
        ...(atk.pairedWith && { pairedWith: atk.pairedWith }),
        damage: r.total,
        hits: atk.hits.length,
        poiseDamageFirstHit: round1(first),
        poiseDamage: round1(r.poiseDamage),
        staggersOnFirstHit: first >= defender.poise.total,
        attacksToKill: htk.attacks,
        status: r.status.filter((s) => s.buildupPerAttack > 0).map((s) => ({ status: s.status, buildupPerAttack: round1(s.buildupPerAttack), resistance: s.resistance, attacksToProc: s.attacksToProc })),
      };
    } catch (e) {
      if (!(e instanceof EngineError)) throw e;
      return { ...base, damage: null, hits: 0, poiseDamageFirstHit: 0, poiseDamage: 0, staggersOnFirstHit: false, attacksToKill: null, status: [], error: e.message };
    }
  });
}

const round1 = (x: number) => Math.round(x * 10) / 10;
const legalityNotes = (data: GameData, ruleset: LadderRuleset, f: Fighter, side: string) =>
  checkLegality(ruleset, { data, fighter: f }).violations.map((v) => `${side} not ladder-legal: ${v.rule} — ${v.detail}`);

const sideInfo = (f: Fighter) => ({ name: f.label, maxHp: f.maxHp, poise: Math.round(f.poise.total * 100) / 100, runeLevel: f.rl });

// ---- matchup_report -----------------------------------------------------------------------------

export interface MatchupReport {
  a: ReturnType<typeof sideInfo>;
  b: ReturnType<typeof sideInfo>;
  aToB: AttackRow[];
  bToA: AttackRow[];
  notes: string[];
  renamed: string[];
  meta: ResultMeta;
}

export function matchupReport(data: GameData, ruleset: LadderRuleset, a: SideSetup, b: SideSetup, opts: MatchupOptions = {}): MatchupReport {
  const renamed: string[] = [];
  const scenario = opts.scenario ?? "duel-start";
  const fa = fighterFor(data, a, scenario, "A", renamed);
  const fb = fighterFor(data, b, scenario, "B", renamed);
  const used = new Set<AssumptionId>();
  const aToB = attackRows(data, fa, fb, opts.attacksA ?? keyAttacks(data, fa.build), used);
  const bToA = attackRows(data, fb, fa, opts.attacksB ?? keyAttacks(data, fb.build), used);
  return {
    a: sideInfo(fa), b: sideInfo(fb), aToB, bToA,
    notes: [...legalityNotes(data, ruleset, fa, "A"), ...legalityNotes(data, ruleset, fb, "B")],
    renamed: [...new Set(renamed)],
    meta: resultMeta(data.patch, used),
  };
}

const rowLine = (r: AttackRow) =>
  r.error ? `  ${r.attack}: ${r.error}`
    : `  ${r.attack} (${r.pairedWith ? `power stance: ${r.pairedWith}` : r.weapon}${r.hits > 1 ? `, ${r.hits} hits` : ""}): ${r.damage ?? "unknown"} damage, ${r.attacksToKill ?? "?"} to kill; poise damage ${r.poiseDamageFirstHit}${r.hits > 1 ? ` first hit / ${r.poiseDamage} total` : ""}${r.staggersOnFirstHit ? " — staggers" : ""}${r.status.length ? `; ${r.status.map((s) => `${s.status} ${s.buildupPerAttack}/${s.resistance} (${s.attacksToProc ?? "?"} to proc)`).join(", ")}` : ""}`;

export function renderMatchup(r: MatchupReport): string {
  const head = (s: MatchupReport["a"]) => `${s.name}: RL ${s.runeLevel}, HP ${s.maxHp}, poise ${s.poise}`;
  return [
    ...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []),
    `A — ${head(r.a)}`, `B — ${head(r.b)}`,
    "", `A → B`, ...r.aToB.map(rowLine),
    "", `B → A`, ...r.bToA.map(rowLine),
    ...(r.notes.length ? ["", ...r.notes] : []),
    "", "Damage is one attack at full HP (Ritual talismans on); attacks to kill repeat it with HP and talismans updating hit by hit.",
    "", ...footer(r.meta),
  ].join("\n");
}

// ---- what_if ------------------------------------------------------------------------------------

export interface WhatIfRow {
  attack: string;
  direction: "dealt" | "taken";
  before: { damage: number | null; attacksToKill: number | null; staggers: boolean };
  after: { damage: number | null; attacksToKill: number | null; staggers: boolean };
}

export interface WhatIfResult {
  changes: string[];
  build: Build;
  before: ReturnType<typeof sideInfo>;
  after: ReturnType<typeof sideInfo>;
  rows: WhatIfRow[];
  warnings: string[];
  renamed: string[];
  meta: ResultMeta;
}

/** The same matchup before and after editing build A: damage dealt and taken, attacks to kill, staggers. */
export function whatIf(data: GameData, ruleset: LadderRuleset, a: SideSetup, edits: BuildEdits, b: SideSetup, opts: MatchupOptions = {}): WhatIfResult {
  const edited = editBuild(data, ruleset, a.build, edits);
  const attacksA = opts.attacksA ?? keyAttacks(data, normaliseBuild(data, a.build).build);
  const before = matchupReport(data, ruleset, a, b, { ...opts, attacksA });
  const after = matchupReport(data, ruleset, { ...a, build: edited.build }, b, { ...opts, attacksA });
  const pick = (r: AttackRow | undefined) => ({ damage: r?.damage ?? null, attacksToKill: r?.attacksToKill ?? null, staggers: r?.staggersOnFirstHit ?? false });
  const rows: WhatIfRow[] = [
    ...before.aToB.map((r, i) => ({ attack: r.attack, direction: "dealt" as const, before: pick(r), after: pick(after.aToB[i]) })),
    ...before.bToA.map((r, i) => ({ attack: r.attack, direction: "taken" as const, before: pick(r), after: pick(after.bToA[i]) })),
  ];
  return {
    changes: edited.changes, build: edited.build, before: before.a, after: after.a, rows,
    warnings: [...edited.warnings, ...[...before.aToB, ...before.bToA, ...after.aToB, ...after.bToA].filter((r) => r.error).map((r) => `${r.attack}: ${r.error}`)].filter((v, i, x) => x.indexOf(v) === i),
    renamed: [...new Set([...edited.renamed, ...before.renamed])],
    meta: resultMeta(data.patch, [...before.meta.assumptionsUsed, ...after.meta.assumptionsUsed]),
  };
}

export function renderWhatIf(r: WhatIfResult): string {
  const d = (x: number | null, y: number | null) => (x === null || y === null ? `${x ?? "?"} → ${y ?? "?"}` : `${x} → ${y}${y !== x ? ` (${y > x ? "+" : ""}${y - x})` : ""}`);
  const line = (w: WhatIfRow) => `  ${w.attack}: ${d(w.before.damage, w.after.damage)} damage, ${d(w.before.attacksToKill, w.after.attacksToKill)} to kill${w.before.staggers !== w.after.staggers ? `; staggers: ${w.before.staggers ? "yes" : "no"} → ${w.after.staggers ? "yes" : "no"}` : ""}`;
  return [
    ...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []),
    `Change: ${r.changes.join("; ") || "none"}`,
    `HP ${d(r.before.maxHp, r.after.maxHp)}, poise ${r.before.poise} → ${r.after.poise}, RL ${r.before.runeLevel} → ${r.after.runeLevel}`,
    "", "Damage you deal:", ...r.rows.filter((w) => w.direction === "dealt").map(line),
    "", "Damage you take:", ...r.rows.filter((w) => w.direction === "taken").map(line),
    ...(r.warnings.length ? ["", ...r.warnings.map((w) => `Warning: ${w}`)] : []),
    "", ...footer(r.meta),
  ].join("\n");
}

// ---- armour_vs_opponent -------------------------------------------------------------------------

export interface ArmourVsResult {
  opponent: ReturnType<typeof sideInfo>;
  sets: { label: string; armour: Build["armour"]; maxHp: number; poise: number; rows: AttackRow[] }[];
  renamed: string[];
  meta: ResultMeta;
}

/** Damage taken from the opponent's attacks wearing each armour set (slots a set leaves out keep the build's piece). */
export function armourVsOpponent(
  data: GameData, me: SideSetup, sets: ({ label?: string } & Partial<Record<ArmourSlot, string | null>>)[], opponent: SideSetup, opts: { attacks?: AttackChoice[]; scenario?: ScenarioName } = {},
): ArmourVsResult {
  if (!sets.length || sets.length > 10) throw new EngineError("Give 1–10 armour sets.", "invalid-option");
  const renamed: string[] = [];
  const scenario = opts.scenario ?? "duel-start";
  const fo = fighterFor(data, opponent, scenario, "opponent", renamed);
  const attacks = opts.attacks ?? keyAttacks(data, fo.build);
  const mine = normaliseBuild(data, me.build);
  renamed.push(...mine.renamed);
  const used = new Set<AssumptionId>();
  const out = sets.map((s, i) => {
    const armour: Build["armour"] = { ...mine.build.armour };
    for (const slot of ["head", "body", "arms", "legs"] as const) {
      if (s[slot] === undefined) continue;
      if (s[slot] === null) { armour[slot] = null; continue; }
      const x = resolveName(data, "armour", s[slot]!, slot);
      if (x.renamed) renamed.push(x.renamed);
      armour[slot] = x.name;
    }
    const f = fighterFor(data, { ...me, build: { ...mine.build, armour } }, scenario, "me", renamed);
    return { label: s.label ?? `set ${i + 1}`, armour, maxHp: f.maxHp, poise: Math.round(f.poise.total * 100) / 100, rows: attackRows(data, fo, f, attacks, used) };
  });
  return { opponent: sideInfo(fo), sets: out, renamed: [...new Set(renamed)], meta: resultMeta(data.patch, used) };
}

export function renderArmourVs(r: ArmourVsResult): string {
  const lines = [...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []), `Opponent: ${r.opponent.name} (RL ${r.opponent.runeLevel})`];
  const first = r.sets[0]!;
  for (const s of r.sets) {
    lines.push("", `${s.label}: ${[s.armour.head, s.armour.body, s.armour.arms, s.armour.legs].map((x) => x ?? "none").join(" / ")} — HP ${s.maxHp}, poise ${s.poise}`);
    s.rows.forEach((row, i) => {
      const ref = first.rows[i]!;
      const diff = s !== first && row.damage !== null && ref.damage !== null ? ` (${row.damage - ref.damage >= 0 ? "+" : ""}${row.damage - ref.damage} vs ${first.label})` : "";
      lines.push(row.error ? `  ${row.attack}: ${row.error}` : `  ${row.attack}: take ${row.damage ?? "?"}${diff}, ${row.attacksToKill ?? "?"} to kill you${row.staggersOnFirstHit ? ", staggers you" : ""}`);
    });
  }
  return [...lines, "", ...footer(r.meta)].join("\n");
}

// ---- status_procs -------------------------------------------------------------------------------

export interface StatusProcsResult {
  attack: string;
  defenderResistances: Record<string, number>;
  statuses: { status: string; buildupPerAttack: number; resistance: number; drainPerSecond: number; attacksToProc: number | null; attacksToProcWithDrain: number | null; procDamage: number | null; note: string }[];
  secondsBetweenAttacks: number | null;
  renamed: string[];
  meta: ResultMeta;
}

/**
 * Attacks needed to proc each status the attack builds up. With secondsBetweenAttacks, buildup drains at the game's player rate
 * (PlayerCommonParam) between attacks — the gap is the caller's input because recovery frames aren't in our data.
 */
export function statusProcs(data: GameData, attacker: SideSetup, attack: AttackChoice, defender: SideSetup, opts: { secondsBetweenAttacks?: number; scenario?: ScenarioName } = {}): StatusProcsResult {
  const renamed: string[] = [];
  const scenario = opts.scenario ?? "duel-start";
  const fa = fighterFor(data, attacker, scenario, "attacker", renamed);
  const fd = fighterFor(data, defender, scenario, "defender", renamed);
  const gap = opts.secondsBetweenAttacks;
  if (gap !== undefined && !(gap >= 0)) throw new EngineError("secondsBetweenAttacks must be 0 or more.", "invalid-option");
  const atk = resolveAttack(data, fa.build, attack);
  const r = computeAttack(data, fa, atk, fd, NEUTRAL_SITUATION);
  const res = resistances(data, fd.stats, fd.armour, fd.effects).values;
  const statuses = r.status.map((s) => {
    const drain = data.raw.statusDrain[s.status] ?? 0;
    let withDrain: number | null = null;
    if (gap !== undefined && s.buildupPerAttack > 0) {
      // Buildup after n attacks: each attack adds b, each gap removes drain × gap (never below 0).
      let total = 0;
      for (let n = 1; n <= 100; n++) {
        total += s.buildupPerAttack;
        if (total >= s.resistance) { withDrain = n; break; }
        total = Math.max(0, total - drain * gap);
      }
    }
    return {
      status: s.status,
      buildupPerAttack: round1(s.buildupPerAttack),
      resistance: s.resistance,
      drainPerSecond: drain,
      attacksToProc: s.attacksToProc,
      attacksToProcWithDrain: withDrain,
      procDamage: procDamage(s.status, fd.maxHp).damage,
      note: `${STATUS_RESISTANCE[s.status] ?? "no"} resistance; ${procDamage(s.status, fd.maxHp).note}`,
    };
  });
  return {
    attack: attack.attack,
    defenderResistances: res,
    statuses,
    secondsBetweenAttacks: gap ?? null,
    renamed: [...new Set(renamed)],
    meta: resultMeta(data.patch, r.assumptionsUsed),
  };
}

export function renderStatusProcs(r: StatusProcsResult): string {
  const lines = [
    ...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []),
    `${r.attack} — defender resistances: ${Object.entries(r.defenderResistances).map(([k, v]) => `${k} ${v}`).join(", ")}`,
    ...(r.statuses.length ? r.statuses.map((s) =>
      `  ${s.status}: ${s.buildupPerAttack} per attack vs ${s.resistance} → ${s.attacksToProc ?? "never"} attack(s) back-to-back` +
      `${r.secondsBetweenAttacks !== null ? `, ${s.attacksToProcWithDrain ?? "never (drain keeps up)"} with ${r.secondsBetweenAttacks} s between (drain ${s.drainPerSecond}/s)` : ""}` +
      `; proc damage ${s.procDamage ?? "over time / none"}`) : ["  This attack builds up no status."]),
  ];
  return [...lines, "", ...footer(r.meta)].join("\n");
}

// ---- trade_timing -------------------------------------------------------------------------------

export interface TradeTimingResult {
  attackA: string;
  attackB: string;
  /** Consecutive offsets with the same verdict, e.g. B starts 0–6 frames after A → trade. */
  ranges: { from: number; to: number; verdict: "trade" | "A wins" | "B wins" | "unknown"; summary: string }[];
  renamed: string[];
  meta: ResultMeta;
}

/** computeTrade at every offset in [from, to] (B starts `offset` frames after A; negative = B first). Input delays are additive. */
export function tradeTiming(
  data: GameData, a: SideSetup, b: SideSetup, choiceA: AttackChoice, choiceB: AttackChoice,
  opts: { from?: number; to?: number; inputDelayA?: number; inputDelayB?: number; scenario?: ScenarioName } = {},
): TradeTimingResult {
  const from = opts.from ?? -30, to = opts.to ?? 30;
  if (!Number.isInteger(from) || !Number.isInteger(to) || to < from || to - from > 120) throw new EngineError("Offsets must be whole frames, from ≤ to, at most 120 apart.", "invalid-option");
  const renamed: string[] = [];
  const scenario = opts.scenario ?? "duel-start";
  const fa = fighterFor(data, a, scenario, "A", renamed);
  const fb = fighterFor(data, b, scenario, "B", renamed);
  const used = new Set<AssumptionId>();
  const ranges: TradeTimingResult["ranges"] = [];
  for (let offset = from; offset <= to; offset++) {
    const t = computeTrade(data, fa, fb, choiceA, choiceB, { offset, ...(opts.inputDelayA !== undefined && { inputDelayA: opts.inputDelayA }), ...(opts.inputDelayB !== undefined && { inputDelayB: opts.inputDelayB }) });
    t.meta.assumptionsUsed.forEach((x) => used.add(x));
    const v = t.verdict;
    const verdict = v.kind === "trade" ? "trade" : v.kind === "no-trade" ? (`${v.winner} wins` as const) : "unknown";
    const summary = v.kind === "unknown" ? v.reason : v.summary;
    const last = ranges[ranges.length - 1];
    if (last && last.verdict === verdict && last.to === offset - 1) last.to = offset;
    else ranges.push({ from: offset, to: offset, verdict, summary });
  }
  return { attackA: choiceA.attack, attackB: choiceB.attack, ranges, renamed: [...new Set(renamed)], meta: resultMeta(data.patch, used) };
}

export function renderTradeTiming(r: TradeTimingResult): string {
  const when = (x: { from: number; to: number }) => {
    const part = (n: number) => (n === 0 ? "together" : n > 0 ? `B ${n}f after A` : `B ${-n}f before A`);
    return x.from === x.to ? part(x.from) : `${part(x.from)} … ${part(x.to)}`;
  };
  return [
    ...(r.renamed.length ? [`Names matched: ${r.renamed.join("; ")}`] : []),
    `A: ${r.attackA} vs B: ${r.attackB} — by when B presses relative to A (frames, 60 fps):`,
    ...r.ranges.map((x) => `  ${when(x)}: ${x.verdict.toUpperCase()}${x.from === x.to ? ` — ${x.summary}` : ` (e.g. at the first offset: ${x.summary})`}`),
    "", ...footer(r.meta),
  ].join("\n");
}
