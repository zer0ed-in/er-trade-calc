// frame_data: an attack's frames from the animation data (FDE) — startup, active frames, hyper armour, counter-hit and parry
// windows, and recovery (when dodge, block, attacks become possible again). Plus a punish check: does my attack land before the
// opponent can dodge or block after theirs (A14)?
// All frames are shown as the planner shows them: data index + 1 (A2). Input delay is additive frames only (rule 6).
import { ASSUMPTIONS, type AssumptionId } from "../assumptions.ts";
import { resolveAttack, type AttackChoice } from "../attacks/attacks.ts";
import { footer, resultMeta } from "../explain/explain.ts";
import type { GameData } from "../game-data.ts";
import { COUNTER_FRAMES_SPEFFECT } from "../interaction/trade.ts";
import { EngineError, NotSupportedError, type Build, type ResultMeta } from "../types.ts";
import { normaliseBuild } from "./names.ts";

const SHOW = ASSUMPTIONS.A2.choice.displayOffset;
const show = (r: [number, number]): [number, number] => [r[0] + SHOW, r[1] + SHOW];
/** Recovery actions reported, in the order players ask about them. */
const RECOVERY = ["Dodge", "Block", "RightAttack", "LeftAttack", "WeaponArt", "Move", "Goods"] as const;

export interface FrameData {
  attack: string;
  weapon: string;
  animation: string;
  /** Frame the first landed hit becomes active (planner numbering). */
  startup: number;
  activeFrames: [number, number][];
  /** Last active frame of the whole attack. */
  lastActive: number;
  hyperArmour: { range: [number, number]; super: boolean }[];
  counterHitWindow: [number, number][];
  parryWindow: [number, number][];
  /** First frame each action is possible again (medium roll / "Regular"); null when the data has no cancel for it. */
  recovery: Record<string, number | null>;
  /** Frames from the last active frame until the attacker can dodge or block again (null if unknown). */
  recoveryAfterActive: number | null;
  notes: string[];
}

export function frameData(data: GameData, buildIn: Build, choice: AttackChoice): FrameData {
  const { build } = normaliseBuild(data, buildIn);
  const atk = resolveAttack(data, build, choice);
  const anim = data.animations.get(atk.entry.filename);
  if (!anim) throw new NotSupportedError(`Frame data for ${atk.name}`, `no animation data for ${atk.entry.filename}`, "animation data");
  const notes: string[] = [];
  const timingUnknown = atk.hits.find((h) => h.timingUnknown);
  if (timingUnknown) notes.push(timingUnknown.timingUnknown!);
  const active = anim.activeFrames.map((f) => show(f.range));
  if (!active.length) throw new NotSupportedError(`Frame data for ${atk.name}`, "its animation lists no active frames", "animation data");
  const lastActive = Math.max(...active.map((r) => r[1]));
  const cancel = (type: string) => {
    const c = anim.cancels?.find((x) => x.type === type);
    const r = c?.range.Regular ?? (c ? Object.values(c.range)[0] : undefined);
    return r ? r[0] + SHOW : null;
  };
  const recovery = Object.fromEntries(RECOVERY.map((t) => [t, cancel(t)]));
  // Startup is the hit row's (what compute_trade uses). Where the animation puts that hit's active frames elsewhere, say so (docs/09 Q).
  const first = atk.hits[0];
  const animFirst = first && anim.activeFrames.find((f) => f.params?.AtkParamID?.includes(first.id));
  if (first && animFirst && animFirst.range[0] !== first.startup) {
    notes.push(`The planner's startup for this hit (${first.startup + SHOW}) differs from the animation's first active frame (${animFirst.range[0] + SHOW}); trades use the planner's.`);
  }
  const free = [recovery.Dodge, recovery.Block].filter((x): x is number => x !== null);
  if (!anim.cancels?.length) notes.push("No cancel data for this animation: recovery is unknown.");
  return {
    attack: atk.name,
    weapon: atk.slot.weapon,
    animation: atk.entry.filename,
    startup: (atk.hits[0]?.startup ?? 0) + SHOW,
    activeFrames: active,
    lastActive,
    hyperArmour: anim.hyperArmour.map((h) => ({ range: show(h.range), super: !!h.super })),
    counterHitWindow: anim.spEffects.filter((s) => s.id === COUNTER_FRAMES_SPEFFECT).map((s) => show(s.range)),
    parryWindow: (anim.canBeParried ?? []).map(show),
    recovery,
    recoveryAfterActive: free.length ? Math.min(...free) - lastActive : null,
    notes,
  };
}

export interface FrameDataResult {
  frames: FrameData[];
  /** Present when the opponent's attack was given: which of my attacks land before they can dodge or block. */
  punish?: { against: FrameData; window: number | null; inputDelay: number; rows: { attack: string; startup: number; lands: boolean | null; margin: number | null }[] };
  meta: ResultMeta;
}

export function frameDataTool(
  data: GameData, build: Build, attacks: AttackChoice[], opts: { opponent?: Build; opponentAttack?: AttackChoice; inputDelay?: number } = {},
): FrameDataResult {
  if (!attacks.length || attacks.length > 20) throw new EngineError("Give 1–20 attacks.", "invalid-option");
  const delay = opts.inputDelay ?? ASSUMPTIONS.A7.choice.defaultFrames;
  if (!Number.isInteger(delay) || delay < 0) throw new EngineError("inputDelay must be a whole number of frames, 0 or more.", "invalid-option");
  const frames = attacks.map((c) => frameData(data, build, c));
  const used: AssumptionId[] = [];
  let punish: FrameDataResult["punish"];
  if (opts.opponentAttack) {
    if (!opts.opponent) throw new EngineError("Give the opponent's build with their attack.", "invalid-option");
    const theirs = frameData(data, opts.opponent, opts.opponentAttack);
    // A14: I start the frame after their last active frame; they're safe from their first dodge/block cancel.
    const window = theirs.recoveryAfterActive === null ? null : theirs.recoveryAfterActive - 1;
    used.push("A14");
    punish = {
      against: theirs, window, inputDelay: delay,
      rows: frames.map((f) => {
        const needed = f.startup + delay;
        return { attack: f.attack, startup: f.startup, lands: window === null ? null : needed <= window, margin: window === null ? null : window - needed };
      }),
    };
  }
  return { frames, ...(punish && { punish }), meta: resultMeta(data.patch, used) };
}

const rng = (r: [number, number][]) => (r.length ? r.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(", ") : "none");

export function renderFrameData(r: FrameDataResult): string {
  const lines: string[] = ["Frames as the planner numbers them (60 fps)."];
  const block = (f: FrameData) => [
    `${f.attack} (${f.weapon}): startup ${f.startup}, active ${rng(f.activeFrames)}`,
    `  hyper armour ${f.hyperArmour.length ? f.hyperArmour.map((h) => `${h.range[0]}–${h.range[1]}${h.super ? " (super)" : ""}`).join(", ") : "none"}; counter-hit window ${rng(f.counterHitWindow)}; parryable ${rng(f.parryWindow)}`,
    `  can act again from: ${Object.entries(f.recovery).filter(([, v]) => v !== null).map(([k, v]) => `${k} ${v}`).join(", ") || "unknown"}` +
      `${f.recoveryAfterActive !== null ? ` (dodge/block ${f.recoveryAfterActive} frames after the last active frame)` : ""}`,
    ...f.notes.map((n) => `  note: ${n}`),
  ];
  for (const f of r.frames) lines.push(...block(f));
  if (r.punish) {
    const p = r.punish;
    lines.push("", `Punishing ${p.against.attack} (${p.against.weapon}):`, ...block(p.against));
    if (p.window === null) lines.push("  Their recovery isn't in the data, so punishes can't be judged.");
    else {
      lines.push(`  Your attack must land within ${p.window} frames of their last active frame${p.inputDelay ? ` (your input delay ${p.inputDelay} frames counted)` : ""}:`);
      for (const x of p.rows) lines.push(`  ${x.attack}: startup ${x.startup} → ${x.lands ? `lands with ${x.margin} frame(s) to spare` : `too slow by ${-x.margin!} frame(s)`}`);
    }
  }
  return [...lines, "", ...footer(r.meta)].join("\n");
}
