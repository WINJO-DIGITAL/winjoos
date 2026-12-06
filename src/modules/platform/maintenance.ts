import { handle, type Registry } from "./worker";

/** Housekeeping jobs, run by the schedules seeded in migration 0001. */
export function registerMaintenance(registry: Registry): void {
  handle(registry, "maintenance.prune_sessions", async (_payload, { pool }) => {
    await pool`delete from os.sessions where expires_at < now() - interval '30 days' or revoked_at < now() - interval '30 days'`;
  });
  handle(registry, "maintenance.prune_finished_jobs", async (_payload, { pool }) => {
    await pool`delete from os.jobs where status = 'done' and finished_at < now() - interval '30 days'`;
    await pool`delete from os.worker_ticks where started_at < now() - interval '30 days'`;
    await pool`delete from os.outbox where dispatched_at < now() - interval '90 days'`;
  });
  handle(registry, "maintenance.prune_rate_limits", async (_payload, { pool }) => {
    await pool`delete from os.rate_limits where window_start < now() - interval '1 day'`;
  });
}
