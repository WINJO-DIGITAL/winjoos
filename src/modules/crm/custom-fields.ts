import type { Db } from "@/lib/db";
import { recordAudit } from "@/modules/platform";
import { InvalidInput, need, type Ctx } from "./context";

export type CustomEntity = "organization" | "person" | "deal";
export type CustomFieldType = "text" | "number" | "date" | "bool" | "select" | "url";
export type CustomFieldDef = {
  id: string; entity: CustomEntity; key: string; label: string; type: CustomFieldType; options: string[]; position: number;
};
export const CUSTOM_FIELD_TYPES: CustomFieldType[] = ["text", "number", "date", "bool", "select", "url"];

export async function customFieldDefs(sql: Db, ventureId: string, entity?: CustomEntity): Promise<CustomFieldDef[]> {
  return sql<CustomFieldDef[]>`
    select id::text, entity, key, label, type, options, position from os.custom_field_defs
    where venture_id = ${ventureId} and (${entity ?? null}::text is null or entity = ${entity ?? null})
    order by entity, position, label`;
}

export async function defineCustomField(
  sql: Db, ctx: Ctx, input: { entity: CustomEntity; label: string; type: CustomFieldType; options?: string[] },
): Promise<string> {
  need(ctx, "venture.settings");
  const label = input.label.trim();
  if (!label) throw new InvalidInput("Give the field a label.", "label");
  if (!CUSTOM_FIELD_TYPES.includes(input.type)) throw new InvalidInput("Unknown field type.", "type");
  const key = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^([0-9])/, "f_$1").slice(0, 40);
  if (!/^[a-z][a-z0-9_]*$/.test(key)) throw new InvalidInput("The label needs at least one letter.", "label");
  const options = (input.options ?? []).map((o) => o.trim()).filter(Boolean);
  if (input.type === "select" && options.length === 0) throw new InvalidInput("A choice field needs at least one option.", "options");
  const rows = await sql<{ id: string }[]>`
    insert into os.custom_field_defs (venture_id, entity, key, label, type, options, position)
    values (${ctx.ventureId}, ${input.entity}, ${key}, ${label}, ${input.type}, ${options}::text[],
      (select coalesce(max(position), 0) + 1 from os.custom_field_defs where venture_id = ${ctx.ventureId} and entity = ${input.entity}))
    on conflict (venture_id, entity, key) do nothing
    returning id::text`;
  if (!rows.length) throw new InvalidInput(`There is already a field called "${label}".`, "label");
  await recordAudit(sql, { actorType: ctx.actor.type, actorId: ctx.actor.id, ventureId: ctx.ventureId,
    action: "crm.custom_field_defined", entityType: "custom_field_def", entityId: rows[0].id, detail: { entity: input.entity, key, type: input.type } });
  return rows[0].id;
}

/** Removes the definition. Values already stored stay in `custom` (nothing is silently deleted) but are no longer shown. */
export async function removeCustomField(sql: Db, ctx: Ctx, id: string): Promise<void> {
  need(ctx, "venture.settings");
  const r = await sql`delete from os.custom_field_defs where id = ${id} and venture_id = ${ctx.ventureId}`;
  if (r.count) await recordAudit(sql, { actorType: ctx.actor.type, actorId: ctx.actor.id, ventureId: ctx.ventureId,
    action: "crm.custom_field_removed", entityType: "custom_field_def", entityId: id });
}

/**
 * Checks and converts submitted values against the definitions. Empty strings clear a value. Keys without a
 * definition are refused, so `custom` only ever holds fields someone decided to keep.
 */
export function validateCustom(defs: CustomFieldDef[], values: Record<string, unknown>): Record<string, unknown> {
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(values)) {
    const def = byKey.get(key);
    if (!def) throw new InvalidInput(`Unknown field "${key}".`, key);
    if (raw == null || raw === "") { out[key] = null; continue; }
    const s = String(raw).trim();
    switch (def.type) {
      case "text":
        if (s.length > 2000) throw new InvalidInput(`${def.label} is too long.`, key);
        out[key] = s; break;
      case "number": {
        const n = Number(s.replace(/,/g, ""));
        if (!Number.isFinite(n)) throw new InvalidInput(`${def.label} must be a number.`, key);
        out[key] = n; break;
      }
      case "date":
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`)))
          throw new InvalidInput(`${def.label} must be a date (YYYY-MM-DD).`, key);
        out[key] = s; break;
      case "bool":
        if (raw === true || /^(true|yes|y|1|on)$/i.test(s)) out[key] = true;
        else if (raw === false || /^(false|no|n|0|off)$/i.test(s)) out[key] = false;
        else throw new InvalidInput(`${def.label} must be yes or no.`, key);
        break;
      case "select":
        if (!def.options.includes(s)) throw new InvalidInput(`${def.label} must be one of: ${def.options.join(", ")}.`, key);
        out[key] = s; break;
      case "url":
        if (!/^https?:\/\/[^\s]+\.[^\s]+$/i.test(s)) throw new InvalidInput(`${def.label} must be a web address.`, key);
        out[key] = s; break;
    }
  }
  return out;
}

/** Merges validated values into an existing object: null removes a key. */
export function applyCustom(current: Record<string, unknown>, changes: Record<string, unknown>): Record<string, unknown> {
  const next = { ...current };
  for (const [k, v] of Object.entries(changes)) {
    if (v == null) delete next[k];
    else next[k] = v;
  }
  return next;
}
