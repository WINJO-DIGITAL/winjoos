import { db } from "@/lib/db";
import { can, checkHealth, deadJobs, recentAudit } from "@/modules/platform";
import { requireActive } from "@/server/session";
import { retryJobAction, runTickAction } from "./actions";

export const metadata = { title: "System" };
export const dynamic = "force-dynamic";

const when = (d: Date | string | null | undefined) =>
  d ? new Date(d).toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" }) : "—";

function ago(seconds: number | null | undefined): string {
  if (seconds == null) return "never";
  if (seconds < 90) return `${seconds}s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
  return `${Math.round(seconds / 3600)} h ago`;
}

export default async function SystemPage() {
  const session = await requireActive("system.view");
  const sql = db();
  const [health, dead, ticks] = await Promise.all([
    checkHealth(sql),
    deadJobs(sql, 20),
    sql<{ id: string; driver: string; started_at: Date; jobs_run: number; jobs_failed: number; events_dispatched: number; error: string | null }[]>`
      select id::text, driver, started_at, jobs_run, jobs_failed, events_dispatched, error from os.worker_ticks order by id desc limit 10`,
  ]);
  const audit = can(session.role, "audit.view") ? await recentAudit(sql, 25) : null;
  const operate = can(session.role, "system.operate");

  return (
    <main className="page">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <h1>System</h1>
          <p className="muted">Health of the database, background worker and job queue. Checked {when(health.checkedAt)}.</p>
        </div>
        <span className={`pill ${health.status}`} data-testid="health-status">{health.status === "ok" ? "All good" : health.status === "degraded" ? "Needs attention" : "Down"}</span>
      </div>

      {health.problems.length > 0 && (
        <div className="alert warn" role="status">
          <ul style={{ margin: 0, paddingLeft: "1.1rem" }}>{health.problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}

      <div className="grid">
        <div className="card"><div className="stat-label">Database</div><div className="stat">{health.database.ok ? `${health.database.latencyMs} ms` : "Unreachable"}</div></div>
        <div className="card"><div className="stat-label">Worker last ran</div><div className="stat">{ago(health.worker?.lastTickAgeSeconds)}</div></div>
        <div className="card"><div className="stat-label">Jobs due / running</div><div className="stat">{health.queue?.due ?? 0} / {health.queue?.running ?? 0}</div></div>
        <div className="card"><div className="stat-label">Failed jobs</div><div className="stat">{health.queue?.dead ?? 0}</div></div>
        <div className="card"><div className="stat-label">Events waiting</div><div className="stat">{health.outbox?.pending ?? 0}</div></div>
      </div>

      {operate && (
        <form action={runTickAction}><button type="submit" className="secondary">Run the worker now</button></form>
      )}

      <section className="section">
        <h2>Failed jobs</h2>
        <div className="table-wrap">
          {dead.length === 0 ? <p className="empty">None. Every job has finished or is still within its retries.</p> : (
            <table>
              <thead><tr><th>Queue</th><th>Attempts</th><th>Last error</th><th>Failed</th>{operate && <th />}</tr></thead>
              <tbody>
                {dead.map((j) => (
                  <tr key={j.id}>
                    <td className="mono">{j.queue}</td><td>{j.attempts}</td><td>{j.last_error}</td><td>{when(j.finished_at)}</td>
                    {operate && (
                      <td><form action={retryJobAction}><input type="hidden" name="jobId" value={j.id} /><button className="small" type="submit">Retry</button></form></td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="section">
        <h2>Recent worker runs</h2>
        <div className="table-wrap">
          {ticks.length === 0 ? <p className="empty">The worker has not run yet. On Vercel it runs every minute; locally, run <code>npm run worker</code>.</p> : (
            <table>
              <thead><tr><th>Started</th><th>How</th><th>Jobs run</th><th>Failed</th><th>Events</th><th>Error</th></tr></thead>
              <tbody>
                {ticks.map((t) => (
                  <tr key={t.id}><td>{when(t.started_at)}</td><td>{t.driver}</td><td>{t.jobs_run}</td><td>{t.jobs_failed}</td><td>{t.events_dispatched}</td><td>{t.error ?? ""}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {audit && (
        <section className="section">
          <h2>Audit log</h2>
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Record</th></tr></thead>
              <tbody>
                {audit.map((a) => (
                  <tr key={a.id}><td>{when(a.at)}</td><td>{a.actor_type}</td><td className="mono">{a.action}</td><td className="mono">{a.entity_type}{a.entity_id ? ` ${a.entity_id.slice(0, 8)}` : ""}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </main>
  );
}
