import type { Db } from "@/lib/db";
import { redact } from "@/lib/log";

export type AuditEntry = {
  actorType: "user" | "system" | "ai" | "integration";
  actorId?: string | null;
  ventureId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  detail?: Record<string, unknown>;
  ipPrefix?: string | null;
};

/** Appends to os.audit_log. Call it with the transaction that made the change, so both commit or neither does. */
export async function recordAudit(sql: Db, e: AuditEntry): Promise<void> {
  const detail = (redact(e.detail ?? {}) ?? {}) as Record<string, unknown>;
  await sql`
    insert into os.audit_log (actor_type, actor_id, venture_id, action, entity_type, entity_id, detail, ip_prefix)
    values (${e.actorType}, ${e.actorId ?? null}, ${e.ventureId ?? null}, ${e.action}, ${e.entityType},
            ${e.entityId ?? null}, ${sql.json(detail as never)}, ${e.ipPrefix ?? null})`;
}

export type AuditRow = {
  id: string; at: Date; actor_type: string; actor_id: string | null; action: string;
  entity_type: string; entity_id: string | null; detail: Record<string, unknown>;
};

export async function recentAudit(sql: Db, limit = 50): Promise<AuditRow[]> {
  return sql<AuditRow[]>`
    select id::text, at, actor_type, actor_id, action, entity_type, entity_id, detail
    from os.audit_log order by id desc limit ${limit}`;
}
