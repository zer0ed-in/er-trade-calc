// Request queue (zer0, 2026-11-27): at most `maxRunning` requests run at once, `maxQueue` wait, and none waits longer than
// `waitMs`; past that the caller gets "busy, retry". Calculations are synchronous, so this bounds waiting time, not CPU use.
export interface LimiterSettings {
  maxRunning: number;
  maxQueue: number;
  waitMs: number;
}

export const DEFAULT_LIMITER: LimiterSettings = { maxRunning: 16, maxQueue: 64, waitMs: 15_000 };

export class Busy extends Error {}

export class Limiter {
  private running = 0;
  private waiting: { start: () => void; timer: ReturnType<typeof setTimeout> }[] = [];

  constructor(readonly settings: LimiterSettings = DEFAULT_LIMITER) {}

  get stats() {
    return { running: this.running, waiting: this.waiting.length, ...this.settings };
  }

  /** Runs `fn` when a slot is free. Throws Busy if the queue is full or the wait passes `waitMs`. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    // A finished request hands its slot straight to the next waiter (running stays the same), so a newcomer can't slip in between.
    if (this.running < this.settings.maxRunning) this.running++;
    else {
      if (this.waiting.length >= this.settings.maxQueue) throw new Busy("The server is busy: try again in a few seconds.");
      await new Promise<void>((resolve, reject) => {
        const entry = {
          start: () => { clearTimeout(entry.timer); resolve(); },
          timer: setTimeout(() => {
            this.waiting = this.waiting.filter((w) => w !== entry);
            reject(new Busy("The server is busy: try again in a few seconds."));
          }, this.settings.waitMs),
        };
        this.waiting.push(entry);
      });
    }
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next.start();
      else this.running--;
    }
  }
}

export function limiterFromEnv(env: NodeJS.ProcessEnv = process.env): LimiterSettings {
  const num = (k: string, d: number) => {
    const v = env[k];
    if (v === undefined || v === "") return d;
    const n = Number(v);
    if (!(Number.isInteger(n) && n > 0)) throw new Error(`${k} must be a positive whole number (got "${v}")`);
    return n;
  };
  return { maxRunning: num("MAX_RUNNING", DEFAULT_LIMITER.maxRunning), maxQueue: num("MAX_QUEUE", DEFAULT_LIMITER.maxQueue), waitMs: num("QUEUE_WAIT_MS", DEFAULT_LIMITER.waitMs) };
}
