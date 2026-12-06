/**
 * The background worker for servers (Docker, a VPS, a laptop). On Vercel, Cron calls /api/worker/tick instead; both
 * run the same `runTick`. Stops cleanly on SIGTERM/SIGINT after the current tick.
 *   npm run worker
 */
import { db } from "@/lib/db";
import { log } from "@/lib/log";
import { runTick } from "@/modules/platform";
import { appRegistry } from "@/server/registry";

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopping = true;
    log.info("worker.stopping", { signal });
  });
}

const IDLE_MS = 5_000;
log.info("worker.started");
while (!stopping) {
  try {
    const r = await runTick(db(), appRegistry(), { driver: "loop", budgetMs: 25_000 });
    if (r.jobsRun + r.jobsFailed + r.eventsDispatched === 0) await new Promise((res) => setTimeout(res, IDLE_MS));
  } catch (err) {
    log.error("worker.tick_error", { error: err });
    await new Promise((res) => setTimeout(res, IDLE_MS * 2));
  }
}
await db().end({ timeout: 10 });
log.info("worker.stopped");
