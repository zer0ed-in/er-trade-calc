// Worker pool (zer0, 2026-11-27): tool calculations run on N worker threads so the main thread (HTTP, queue, Discord bot) stays
// responsive. At most N run at once; the Limiter queues the rest (64 waiting, 15 s) and answers "busy" past that.
// A worker that takes longer than `jobTimeoutMs` is replaced; a crashed worker restarts. Each worker holds its own game data (~170 MB).
// One worker stays free for quick calls (zer0, 2026-11-28): slow tools pass a second gate that lets at most N − 1 of them run or wait
// for a worker, so a 1 ms question never queues behind a row of multi-second stat searches. With 1 worker there is nothing to reserve.
import { Worker } from "node:worker_threads";
import { Limiter, type LimiterSettings } from "./limiter.ts";
import type { ToolResultT } from "./server.ts";

interface Slot {
  worker: Worker;
  ready: Promise<void>;
  job?: { id: number; resolve: (r: ToolResultT) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
}

export interface PoolSettings extends LimiterSettings {
  /** A single calculation running longer than this is stopped and its worker replaced. */
  jobTimeoutMs: number;
}

/**
 * Tools that can take hundreds of ms to seconds (timed 2026-11-28 with planner exports: optimize_stats 50 ms – 2 s, optimize_talismans
 * ~150 ms). Every other tool stayed under ~60 ms, including find_armour with top 50.
 */
export const SLOW_TOOLS: ReadonlySet<string> = new Set(["optimize_stats", "optimize_talismans"]);

const WORKER_URL = new URL("./worker.ts", import.meta.url);

export class WorkerPool {
  private slots: Slot[] = [];
  private nextId = 1;
  readonly limiter: Limiter;
  /** Gate in front of the slow tools: at most workers − 1 of them hold or wait for a worker. */
  readonly slowLimiter: Limiter;
  private completed = 0;
  private durations: { at: number; ms: number }[] = [];

  constructor(public settings: PoolSettings, private readonly slowTools: ReadonlySet<string> = SLOW_TOOLS) {
    this.limiter = new Limiter(settings);
    // Slow calls may wait in both gates, so their worst-case wait is up to 2 × waitMs; quick calls wait at most waitMs.
    this.slowLimiter = new Limiter({ ...settings, maxRunning: Math.max(1, settings.maxRunning - 1) });
    for (let i = 0; i < settings.maxRunning; i++) this.slots.push(this.spawn());
  }

  private spawn(): Slot {
    // Workers load the .ts sources through tsx, the same way the server runs.
    const worker = new Worker(WORKER_URL, { execArgv: ["--import", "tsx"] });
    const slot: Slot = { worker, ready: Promise.resolve() };
    slot.ready = new Promise((resolve, reject) => {
      const onMsg = (m: { ready?: boolean }) => { if (m.ready) { worker.off("message", onMsg); resolve(); } };
      worker.on("message", onMsg);
      worker.once("error", reject);
    });
    worker.on("message", (m: { id?: number; result?: ToolResultT; error?: string }) => {
      const job = slot.job;
      if (m.id === undefined || !job || m.id !== job.id) return;
      clearTimeout(job.timer);
      slot.job = undefined;
      if (m.error !== undefined) job.reject(new Error(m.error));
      else job.resolve(m.result!);
    });
    worker.on("error", (e) => console.error("worker crashed:", e));
    worker.on("exit", (code) => {
      const job = slot.job;
      slot.job = undefined;
      if (job) { clearTimeout(job.timer); job.reject(new Error(`worker exited (${code})`)); }
      if (this.closed) return;
      // Replace a worker that died on its own (a timed-out one was already replaced, so it's no longer in the list).
      const i = this.slots.indexOf(slot);
      if (i >= 0) this.slots[i] = this.spawn();
    });
    return slot;
  }

  private closed = false;

  /** Waits until every worker has loaded its data (server start). */
  async ready(): Promise<void> {
    await Promise.all(this.slots.map((s) => s.ready));
  }

  /** Runs a tool on a free worker (queued by the Limiter: throws Busy when full or after waiting too long). */
  call(tool: string, args: Record<string, unknown>): Promise<ToolResultT> {
    if (this.slowTools.has(tool) && this.slots.length > 1) return this.slowLimiter.run(() => this.runOnWorker(tool, args));
    return this.runOnWorker(tool, args);
  }

  private runOnWorker(tool: string, args: Record<string, unknown>): Promise<ToolResultT> {
    return this.limiter.run(async () => {
      const slot = this.slots.find((s) => !s.job);
      // The Limiter allows at most `maxRunning` = number of workers at once, so a free worker exists.
      if (!slot) throw new Error("no free worker (limiter and pool out of step)");
      // Reserve the worker before any await, so two jobs can never pick the same idle worker.
      const id = this.nextId++;
      let settle!: { resolve: (r: ToolResultT) => void; reject: (e: Error) => void };
      const done = new Promise<ToolResultT>((resolve, reject) => { settle = { resolve, reject }; });
      const job = { id, ...settle, timer: undefined as unknown as ReturnType<typeof setTimeout> };
      slot.job = job;
      try {
        await slot.ready;
      } catch (e) {
        slot.job = undefined;
        throw e;
      }
      const started = Date.now();
      job.timer = setTimeout(() => {
        slot.job = undefined;
        // Swap in a fresh worker first, so the next job never goes to the one being stopped.
        const i = this.slots.indexOf(slot);
        if (i >= 0) this.slots[i] = this.spawn();
        void slot.worker.terminate();
        job.reject(new Error(`calculation took longer than ${this.settings.jobTimeoutMs / 1000} s`));
      }, this.settings.jobTimeoutMs);
      slot.worker.postMessage({ id, tool, args });
      const result = await done;
      this.record(Date.now() - started);
      return result;
    });
  }

  private record(ms: number) {
    const now = Date.now();
    this.completed++;
    this.durations.push({ at: now, ms });
    while (this.durations.length && now - this.durations[0]!.at > 3600_000) this.durations.shift();
  }

  /** For /health and the Discord status: workers busy, queue, calls and average time over the last 5 minutes / hour. */
  stats() {
    const now = Date.now();
    const last5 = this.durations.filter((d) => now - d.at <= 5 * 60_000);
    return {
      workers: this.slots.length,
      busy: this.slots.filter((s) => s.job).length,
      waiting: this.limiter.stats.waiting + this.slowLimiter.stats.waiting,
      maxQueue: this.settings.maxQueue,
      callsLastHour: this.durations.length,
      callsLast5Min: last5.length,
      avgMsLast5Min: last5.length ? Math.round(last5.reduce((a, d) => a + d.ms, 0) / last5.length) : null,
      avgMsLastHour: this.durations.length ? Math.round(this.durations.reduce((a, d) => a + d.ms, 0) / this.durations.length) : null,
      callsSinceStart: this.completed,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.slots.map((s) => s.worker.terminate()));
  }
}

export function poolFromEnv(env: NodeJS.ProcessEnv = process.env): PoolSettings {
  const num = (k: string, d: number) => {
    const v = env[k];
    if (v === undefined || v === "") return d;
    const n = Number(v);
    if (!(Number.isInteger(n) && n > 0)) throw new Error(`${k} must be a positive whole number (got "${v}")`);
    return n;
  };
  return { maxRunning: num("WORKERS", 2), maxQueue: num("MAX_QUEUE", 64), waitMs: num("QUEUE_WAIT_MS", 15_000), jobTimeoutMs: num("JOB_TIMEOUT_MS", 60_000) };
}
