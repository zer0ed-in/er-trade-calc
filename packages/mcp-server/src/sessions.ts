// Build sessions (zer0, 2026-11-27; reworked 2026-11-28): a player uploads exactly two builds through the Discord bot, theirs ("you")
// and their opponent's, and gets a code; any AI that sends the code to the MCP tools uses those builds (sharing a code shares the
// builds — intended). A new upload replaces both builds and gets a new code. Held in memory only: sessions are short (15 min idle,
// 6 h max), so losing them on a restart just means re-uploading. Requires a single server instance. The clock is injectable for tests.
import { randomInt } from "node:crypto";
import type { Build } from "@ertc/engine";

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

export interface Session {
  code: string;
  /** Discord user id of the uploader: one session per user. Memory only, deleted with the session. */
  owner: string;
  you: Build;
  opponent: Build;
  createdAt: number;
  lastActive: number;
}

export class SessionError extends Error {
  constructor(message: string, readonly code: "full" | "unknown-code" | "expired") {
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

  /** Every session holds exactly two builds. */
  get buildCount(): number {
    return this.byCode.size * 2;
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
  upload(owner: string, you: Build, opponent: Build): Session {
    const t = this.now();
    const old = this.ofOwner(owner);
    if (old) this.drop(old);
    else {
      this.sweep();
      if (this.byCode.size >= this.limits.maxSessions) throw new SessionError("The server is full right now: try again in a few minutes.", "full");
    }
    const s: Session = { code: this.newCode(), owner, you, opponent, createdAt: t, lastActive: t };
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

  /** One of the session's two builds. Touches the session. */
  build(codeInput: string, role: Role): Build {
    return this.get(codeInput)[role];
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
