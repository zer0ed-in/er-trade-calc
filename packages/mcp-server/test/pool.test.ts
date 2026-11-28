// Worker pool: same answers as running in-process, never more than N at once, busy when full, a stuck worker is replaced.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Busy } from "../src/limiter.ts";
import { SLOW_TOOLS, WorkerPool } from "../src/pool.ts";
import { toolHandlers } from "../src/server.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const builds = JSON.parse(readFileSync(ROOT + "fixtures/golden/summary.json", "utf8")).builds;
const ME = builds["dextra-erpvp-164"], OPP = builds["dextra-138"];

describe("WorkerPool", () => {
  let pool: WorkerPool;
  beforeAll(async () => {
    // No slow-tool gate here: this block checks the plain worker/queue limits with a long-running tool.
    pool = new WorkerPool({ maxRunning: 2, maxQueue: 3, waitMs: 20_000, jobTimeoutMs: 30_000 }, new Set());
    await pool.ready();
  }, 60_000);
  afterAll(() => pool.close());

  it("a tool on a worker answers exactly as in-process", async () => {
    const args = { build: ME };
    const local = toolHandlers().get("build_summary")!(args);
    const remote = await pool.call("build_summary", args);
    expect(remote).toEqual(local);
  }, 60_000);

  it("never runs more than its workers at once, queues the rest, refuses past the queue", async () => {
    const heavy = () => pool.call("optimize_talismans", { build: ME, opponent: OPP, top: 1 });
    const accepted = Array.from({ length: 5 }, heavy); // 2 running + 3 waiting
    await new Promise((r) => setTimeout(r, 20));
    expect(pool.stats()).toMatchObject({ workers: 2, busy: 2, waiting: 3 });
    await expect(heavy()).rejects.toThrow(Busy);
    const results = await Promise.all(accepted);
    for (const r of results) expect(r.isError).toBeFalsy();
    expect(pool.stats()).toMatchObject({ busy: 0, waiting: 0 });
  }, 120_000);
});

describe("WorkerPool keeps one worker free for quick calls", () => {
  it("slow tools use at most workers − 1; a quick call is answered while slow ones are still queued", async () => {
    expect([...SLOW_TOOLS].sort()).toEqual(["optimize_stats", "optimize_talismans"]);
    const pool = new WorkerPool({ maxRunning: 2, maxQueue: 8, waitMs: 60_000, jobTimeoutMs: 60_000 });
    await pool.ready();
    let slowDone = 0;
    const slow = Array.from({ length: 3 }, () => pool.call("optimize_talismans", { build: ME, opponent: OPP, top: 1 }).then((r) => { slowDone++; return r; }));
    await new Promise((r) => setTimeout(r, 20));
    expect(pool.stats()).toMatchObject({ busy: 1, waiting: 2 }); // one slow running, two held at the gate, one worker free
    const quick = await pool.call("find_item", { query: "misericorde" });
    expect(quick.isError).toBeFalsy();
    expect(slowDone).toBeLessThan(3); // answered without waiting for the slow queue to drain
    for (const r of await Promise.all(slow)) expect(r.isError).toBeFalsy();
    await pool.close();
  }, 120_000);

  it("with a single worker, slow tools still run (nothing to reserve)", async () => {
    const pool = new WorkerPool({ maxRunning: 1, maxQueue: 2, waitMs: 60_000, jobTimeoutMs: 60_000 });
    await pool.ready();
    expect((await pool.call("optimize_talismans", { build: ME, opponent: OPP, top: 1 })).isError).toBeFalsy();
    await pool.close();
  }, 120_000);
});

describe("WorkerPool timeouts", () => {
  it("a calculation over the time limit fails, and its worker is replaced so the next call works", async () => {
    const pool = new WorkerPool({ maxRunning: 1, maxQueue: 2, waitMs: 20_000, jobTimeoutMs: 5 });
    await pool.ready();
    await expect(pool.call("optimize_talismans", { build: ME, opponent: OPP, top: 1 })).rejects.toThrow(/longer than/);
    pool.settings.jobTimeoutMs = 30_000;
    const r = await pool.call("find_item", { query: "misericorde" });
    expect(r.isError).toBeFalsy();
    expect(pool.stats().workers).toBe(1);
    await pool.close();
  }, 120_000);
});
