// Discord command logic, separate from discord.js so it can be tested without Discord. discord.ts only wires events to these.
// Replies are plain text; the credit line goes on every reply (rule 9).
import { inventorySummary, loadBuild } from "@ertc/builds";
import { apiLegal, CREDIT_LINE, psnOnlyNote, runeLevelRule, EngineError, normaliseBuild, runeLevel, type Build, type GameData, type InventorySummary, type LadderRuleset } from "@ertc/engine";
import { SessionError, type Session, type SessionStore } from "./sessions.ts";

export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
export const UPLOAD_COOLDOWN_MS = 10_000;

export interface BotContext {
  data: GameData;
  /** ERPvP ladder rules: a build that breaks them is still saved (calculations work on any build); the reply just notes it. */
  ruleset: LadderRuleset;
  store: SessionStore;
  now?: () => number;
}

const lastUpload = new Map<string, number>();

const buildLine = (who: string, b: Build, data: GameData) => `${who}: ${b.name ?? "build"} (RL ${runeLevel(data, b)})`;

const howTo = (s: Session, store: SessionStore) =>
  `Tell your AI: "use er-trade-calc code ${s.code}". Anyone with the code can use these builds. ` +
  `Deleted after ${store.limits.idleMs / 60_000} minutes without use, or ${store.limits.maxAgeMs / 3600_000} hours after upload. A new upload replaces both builds and gives a new code.`;

// Links in <…> so Discord shows the credit without three big link previews (rule 9: the credit stays visible).
const discordCredit = CREDIT_LINE.replace(/(https?:\/\/[^\s),]+)/g, "<$1>");
const withCredit = (text: string) => `${text}\n-# ${discordCredit}`;

export interface UploadFile {
  /** The attachment's contents (undefined if it wasn't downloaded, e.g. too big). */
  text?: string;
  /** Size as Discord reports it (checked before downloading). */
  sizeBytes: number;
  name: string;
}

export interface UploadResult {
  /** false = nothing was saved; the reply explains why and Discord offers "Try again". */
  ok: boolean;
  text: string;
}

/**
 * The upload form (zer0, 2026-11-28): exactly two planner exports, the player's build and their opponent's. Both are read and checked
 * before anything is saved; if either fails, nothing is saved (all or nothing). Ladder legality is a note, never a reason to refuse.
 * One upload every 10 s per user.
 */
export function uploadPairCommand(ctx: BotContext, owner: string, files: { you: UploadFile; opponent: UploadFile }): UploadResult {
  const now = (ctx.now ?? Date.now)();
  const fail = (text: string): UploadResult => ({ ok: false, text: withCredit(`${text}\nNothing was saved.`) });
  if (lastUpload.size > 1000) for (const [k, t] of lastUpload) if (now - t >= UPLOAD_COOLDOWN_MS) lastUpload.delete(k);
  const last = lastUpload.get(owner);
  if (last !== undefined && now - last < UPLOAD_COOLDOWN_MS) return fail(`One upload every ${UPLOAD_COOLDOWN_MS / 1000} seconds: try again in ${Math.ceil((UPLOAD_COOLDOWN_MS - (now - last)) / 1000)} s.`);
  const parsed: Record<"you" | "opponent", { build: Build; notes: string[]; inventory?: InventorySummary }> = {} as never;
  for (const role of ["you", "opponent"] as const) {
    const f = files[role];
    const who = role === "you" ? "Your build" : "Opponent's build";
    if (f.sizeBytes > MAX_UPLOAD_BYTES) return fail(`${who} (${f.name}) is over 2 MB: upload the .json from the planner's "Export and save".`);
    if (f.text === undefined) return fail(`${who} (${f.name}) couldn't be downloaded from Discord.`);
    try {
      const loaded = loadBuild(f.text, (n) => ctx.data.weaponMeta.get(n)?.somber ?? false);
      const build = normaliseBuild(ctx.data, loaded.build).build;
      runeLevel(ctx.data, build);
      const legal = apiLegal(ctx, build);
      const notes = [...loaded.warnings];
      if (!legal.legal) notes.push(`not legal under ERPvP ladder rules (${[...(legal.runeLevel.ok ? [] : [`rune level ${legal.runeLevel.actual}, ladder ${runeLevelRule(legal.runeLevel)}`]), ...legal.violations.map((v) => v.rule)].join("; ")}). Calculations still work; ask your AI to check_legality for details.`);
      else notes.push(...psnOnlyNote(legal.runeLevel));
      // The inventory comes only from a planner export (JSON or base64). loadBuild above already accepted the file, so a parse failure
      // here means it was a neutral build, which is a valid upload without an inventory: said in the reply, not hidden.
      let inventory: InventorySummary | undefined;
      try { inventory = inventorySummary(f.text); } catch (e) {
        if (!(e instanceof EngineError)) throw e;
        notes.push("this file has no inventory (not a planner export), so list_inventory can't answer for it.");
      }
      parsed[role] = { build, notes, ...(inventory && { inventory }) };
    } catch (e) {
      if (e instanceof EngineError) return fail(`${who} (${f.name}): ${e.message}`);
      throw e;
    }
  }
  try {
    const s = ctx.store.upload(owner, parsed.you.build, parsed.opponent.build, {
      ...(parsed.you.inventory && { you: parsed.you.inventory }), ...(parsed.opponent.inventory && { opponent: parsed.opponent.inventory }),
    });
    const owned = (inv?: InventorySummary) => inv
      ? `${inv.weapons.length} weapons, ${inv.talismans.length} talismans, ${Object.values(inv.armour).reduce((n, a) => n + a.length, 0)} armour pieces (unique)`
      : "none";
    lastUpload.set(owner, now);
    return {
      ok: true,
      text: withCredit([
        `Code **${s.code}**`,
        buildLine("You", s.you, ctx.data),
        buildLine("Opponent", s.opponent, ctx.data),
        `Inventory — you: ${owned(parsed.you.inventory)}; opponent: ${owned(parsed.opponent.inventory)}.`,
        ...parsed.you.notes.map((n) => `Note (you): ${n}`),
        ...parsed.opponent.notes.map((n) => `Note (opponent): ${n}`),
        howTo(s, ctx.store),
      ].join("\n")),
    };
  } catch (e) {
    if (e instanceof SessionError) return fail(e.message);
    throw e;
  }
}

export function listCommand(ctx: BotContext, owner: string): string {
  const s = ctx.store.ofOwner(owner);
  if (!s) return withCredit("You have no builds uploaded. Use /ertc build upload.");
  const mins = Math.max(0, Math.round((ctx.store.expiresAt(s) - (ctx.now ?? Date.now)()) / 60_000));
  // Edits from the AI are saved as versions (D22); the list shows the latest and how many there are.
  const latest = (who: string, role: "you" | "opponent") => `${buildLine(who, s[role], ctx.data)}${s.versions[role].length > 1 ? ` · v${s.versions[role].at(-1)!.version}, ${s.versions[role].length} versions kept` : ""}`;
  return withCredit([`Code **${s.code}**`, latest("You", "you"), latest("Opponent", "opponent"), howTo(s, ctx.store), `Without use, it's deleted in about ${mins} min.`].join("\n"));
}

export function endCommand(ctx: BotContext, owner: string): string {
  return withCredit(ctx.store.end(owner) ? "Your builds are deleted; the code no longer works." : "You have no builds uploaded.");
}

export interface StatusInfo {
  ok: boolean;
  sessions: number;
  maxSessions: number;
  builds: number;
  workers: number;
  busy: number;
  waiting: number;
  avgMsLastHour: number | null;
  callsLastHour: number;
  discordPingMs: number | null;
  startedAt: number;
  patch: string;
  version: string | null;
}

/** /status (and later the live status message): Available / Busy / Down, as agreed with zer0 2026-11-27. */
export function statusText(s: StatusInfo, now = Date.now()): string {
  const state = !s.ok ? "🔴 Down" : s.busy >= s.workers || s.waiting > 0 ? "🟡 Busy" : "🟢 Available";
  const up = Math.floor((now - s.startedAt) / 60_000);
  const t = Math.floor(now / 1000);
  return [
    `**ER Trade Calc: ${state.split(" ")[1]}** ${state.split(" ")[0]}`,
    `Players with builds: **${s.sessions} / ${s.maxSessions}**`,
    `Builds stored: **${s.builds}**`,
    `Calculators: **${s.busy}/${s.workers} busy** · ${s.waiting} waiting`,
    // Same window as the call count below (zer0's test 8.4: a 5-minute average showed "—" next to 29 calls in the hour).
    `Avg calculation (last hour): **${s.avgMsLastHour === null ? "—" : `${s.avgMsLastHour} ms`}**`,
    `Calculations (last hour): **${s.callsLastHour}**`,
    `Discord latency: **${s.discordPingMs === null || s.discordPingMs < 0 ? "—" : `${Math.round(s.discordPingMs)} ms`}**`,
    `Up ${up >= 60 ? `${Math.floor(up / 60)} h ` : ""}${up % 60} m · patch ${s.patch}${s.version ? ` · version ${s.version.slice(0, 7)}` : ""}`,
    `Updated <t:${t}:T> · <t:${t}:R>`,
    `-# ${discordCredit}`,
  ].join("\n");
}

/** Test hook: forget upload cooldowns. */
export const resetCooldowns = () => lastUpload.clear();
