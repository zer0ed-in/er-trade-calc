// Build sessions (zer0, 2026-11-27; reworked 2026-11-28): a player uploads exactly two builds through the Discord bot, theirs ("you")
// and their opponent's, and gets a code; any AI that sends the code to the MCP tools uses those builds (sharing a code shares the
// builds — intended). A new upload replaces both builds and gets a new code. Held in memory only: sessions are short (15 min idle,
// 6 h max), so losing them on a restart just means re-uploading. Requires a single server instance. The clock is injectable for tests.
// Versions (zer0, 2026-11-30): edit_build saves an edited build as a new version under the same code instead of handing the full build
// to the AI. The hosted server accepts builds only by code, so an AI can never drift onto a build it rebuilt from earlier results.
import { createHash, randomInt } from "node:crypto";
import type { Build, InventorySummary } from "@ertc/engine";

export interface SessionLimits {
  /** Active sessions at once; uploads past this are refused. */
  maxSessions: number;
  /** A session with no activity for this long is deleted. Activity = any bot command on it or any tool call using its code. */
  idleMs: number;
  /** A session is deleted this long after it was created, however active. */
  maxAgeMs: number;
}

export const DEFAULT_LIMITS: SessionLimits = { maxSessions: 500, idleMs: 15 * 60_000, maxAgeMs: 6 * 3600_000 };

/** The two fixed roles in every session. */
export type Role = "you" | "opponent";
export const ROLES: readonly Role[] = ["you", "opponent"];

/**
 * Versions kept per role. v1 (the upload) is never dropped, so the player can always go back to it; past the cap the oldest edit goes.
 * Worst case 20 × 2 roles × 500 sessions × under 2 KB per neutral build (tested) ≈ 40 MB, which the one Railway instance holds.
 */
export const MAX_VERSIONS = 20;

export interface BuildVersion {
  /** 1 = the uploaded build; each saved edit gets the next number (numbers are never reused, even after the oldest edit is dropped). */
  version: number;
  build: Build;
  fingerprint: string;
  /** The version this one was edited from (none for v1). */
  parent?: number;
  /** What changed from the parent, in edit_build's words. */
  changes: string[];
  createdAt: number;
}

/**
 * Short, stable id of a build's contents: the first 8 hex characters of SHA-256 over its JSON with keys sorted. The name and id are
 * left out, so renaming doesn't change it and any stat point, item or slot does. 8 hex = 32 bits: collisions between the ≤20 versions
 * of one code are negligible, and it is a label for spotting "which build was this?", not a security check.
 */
export function buildFingerprint(b: Build): string {
  const { name: _name, id: _id, ...rest } = b;
  const canonical = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canonical)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
    : v;
  return createHash("sha256").update(JSON.stringify(canonical(rest))).digest("hex").slice(0, 8);
}

export interface Session {
  code: string;
  /** Discord user id of the uploader: one session per user. Memory only, deleted with the session. */
  owner: string;
  /** The latest version of each build (kept in step with `versions` by the store). */
  you: Build;
  opponent: Build;
  /** Every kept version per role, oldest first; the last one is the latest. */
  versions: Record<Role, BuildVersion[]>;
  /** What each uploaded character owns, deduplicated (D23; ~4 KB each). Belongs to the upload: edits change gear, not ownership. */
  inventory: Partial<Record<Role, InventorySummary>>;
  createdAt: number;
  lastActive: number;
}

export class SessionError extends Error {
  constructor(message: string, readonly code: "full" | "unknown-code" | "expired" | "unknown-version") {
    super(message);
  }
}

// No look-alikes (0/O, 1/I/L): codes are read off a screen and typed into a chat.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_PATTERN = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
export const normaliseCode = (s: string) => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^(.{4})(.{4})$/, "$1-$2");

export class SessionStore {
  private byCode = new Map<string, Session>();
  private byOwner = new Map<string, string>();

  constructor(readonly limits: SessionLimits = DEFAULT_LIMITS, private readonly now: () => number = Date.now) {}

  get size(): number {
    return this.byCode.size;
  }

  /** Builds held, counting every kept version. */
  get buildCount(): number {
    let n = 0;
    for (const s of this.byCode.values()) n += s.versions.you.length + s.versions.opponent.length;
    return n;
  }

  private newCode(): string {
    for (;;) {
      const raw = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
      const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
      if (!this.byCode.has(code)) return code;
    }
  }

  private expired(s: Session, t: number): "idle" | "max-age" | null {
    if (t - s.createdAt >= this.limits.maxAgeMs) return "max-age";
    if (t - s.lastActive >= this.limits.idleMs) return "idle";
    return null;
  }

  private drop(s: Session): void {
    this.byCode.delete(s.code);
    if (this.byOwner.get(s.owner) === s.code) this.byOwner.delete(s.owner);
  }

  /** Deletes expired sessions; returns how many. Run every minute (and lazily on every lookup). */
  sweep(): number {
    const t = this.now();
    let n = 0;
    for (const s of [...this.byCode.values()]) if (this.expired(s, t)) { this.drop(s); n++; }
    return n;
  }

  /** The owner's live session, if any (touches it). */
  ofOwner(owner: string): Session | undefined {
    const code = this.byOwner.get(owner);
    if (!code) return undefined;
    const s = this.byCode.get(code);
    if (!s || this.expired(s, this.now())) { if (s) this.drop(s); return undefined; }
    s.lastActive = this.now();
    return s;
  }

  /**
   * Saves the owner's two builds under a new code. Any earlier session of theirs is deleted (its code stops working): a new upload
   * always replaces both builds.
   */
  upload(owner: string, you: Build, opponent: Build, inventory: Partial<Record<Role, InventorySummary>> = {}): Session {
    const t = this.now();
    const old = this.ofOwner(owner);
    if (old) this.drop(old);
    else {
      this.sweep();
      if (this.byCode.size >= this.limits.maxSessions) throw new SessionError("The server is full right now: try again in a few minutes.", "full");
    }
    const first = (build: Build): BuildVersion[] => [{ version: 1, build, fingerprint: buildFingerprint(build), changes: [], createdAt: t }];
    const s: Session = { code: this.newCode(), owner, you, opponent, versions: { you: first(you), opponent: first(opponent) }, inventory, createdAt: t, lastActive: t };
    this.byCode.set(s.code, s);
    this.byOwner.set(owner, s.code);
    return s;
  }

  /** Session by code (any user — sharing is intended). Touches it. Throws a plain-English error if unknown or expired. */
  get(codeInput: string): Session {
    const code = normaliseCode(codeInput);
    const s = this.byCode.get(code);
    if (!s) throw new SessionError(`No session with code ${code}. Codes expire after ${this.limits.idleMs / 60_000} minutes without use; upload again with /ertc build upload in Discord.`, "unknown-code");
    const why = this.expired(s, this.now());
    if (why) {
      this.drop(s);
      throw new SessionError(why === "idle" ? `Session ${code} expired after ${this.limits.idleMs / 60_000} minutes without use. Upload again with /ertc build upload.` : `Session ${code} reached its ${this.limits.maxAgeMs / 3600_000}-hour limit. Upload again with /ertc build upload.`, "expired");
    }
    s.lastActive = this.now();
    return s;
  }

  /** One of the session's two builds (latest version). Touches the session. */
  build(codeInput: string, role: Role): Build {
    return this.get(codeInput)[role];
  }

  /** A version of one build: the given number, or the latest. Touches the session. */
  version(codeInput: string, role: Role, n?: number): BuildVersion {
    const s = this.get(codeInput);
    const list = s.versions[role];
    if (n === undefined) return list[list.length - 1]!;
    const v = list.find((x) => x.version === n);
    if (!v) throw new SessionError(`${s.code} ${role} has no v${n}. Kept versions: ${list.map((x) => `v${x.version}`).join(", ")} (call get_session to see them).`, "unknown-version");
    return v;
  }

  /** Saves an edited build as the next version of `role`; it becomes the latest. Drops the oldest edit (never v1) past MAX_VERSIONS. */
  saveVersion(codeInput: string, role: Role, build: Build, parent: number, changes: string[]): BuildVersion {
    const s = this.get(codeInput);
    const list = s.versions[role];
    const v: BuildVersion = { version: list[list.length - 1]!.version + 1, build, fingerprint: buildFingerprint(build), parent, changes, createdAt: this.now() };
    list.push(v);
    if (list.length > MAX_VERSIONS) list.splice(1, 1);
    s[role] = build;
    return v;
  }

  end(owner: string): boolean {
    const s = this.ofOwner(owner);
    if (!s) return false;
    this.drop(s);
    return true;
  }

  /** When the session will be deleted if nothing else happens. */
  expiresAt(s: Session): number {
    return Math.min(s.lastActive + this.limits.idleMs, s.createdAt + this.limits.maxAgeMs);
  }
}

/** Limits from environment variables (Railway settings), with the defaults agreed 2026-11-27. */
export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): SessionLimits {
  const num = (k: string, d: number) => {
    const v = env[k];
    if (v === undefined || v === "") return d;
    const n = Number(v);
    if (!(n > 0)) throw new Error(`${k} must be a positive number (got "${v}")`);
    return n;
  };
  return {
    maxSessions: num("MAX_SESSIONS", DEFAULT_LIMITS.maxSessions),
    idleMs: num("SESSION_IDLE_MINUTES", DEFAULT_LIMITS.idleMs / 60_000) * 60_000,
    maxAgeMs: num("SESSION_MAX_HOURS", DEFAULT_LIMITS.maxAgeMs / 3600_000) * 3600_000,
  };
}
