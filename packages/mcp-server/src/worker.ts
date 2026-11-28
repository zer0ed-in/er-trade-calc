// Worker thread: runs tool calculations off the main thread (pool.ts). Loads its own copy of the game data once.
import { parentPort } from "node:worker_threads";
import { toolHandlers } from "./server.ts";

const handlers = toolHandlers();
parentPort!.on("message", (msg: { id: number; tool: string; args: Record<string, unknown> }) => {
  try {
    const fn = handlers.get(msg.tool);
    if (!fn) throw new Error(`unknown tool ${msg.tool}`);
    parentPort!.postMessage({ id: msg.id, result: fn(msg.args) });
  } catch (e) {
    // Engine errors are already turned into tool results by the handlers; anything here is a bug. Full error to the log.
    console.error(`worker: ${msg.tool} failed:`, e);
    parentPort!.postMessage({ id: msg.id, error: (e as Error).message });
  }
});
parentPort!.postMessage({ ready: true });
