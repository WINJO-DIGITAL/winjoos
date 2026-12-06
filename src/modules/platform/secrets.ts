import type { Db } from "@/lib/db";
import { decrypt, encrypt } from "@/lib/crypto";
import { recordAudit } from "./audit";

/**
 * Encrypted settings such as AI keys and mailbox passwords. Values go in and come out only on the server; listing
 * returns names and dates, never values. A venture-scoped secret overrides a global one of the same name.
 */
const NAME = /^[a-z0-9_.-]{1,80}$/;

export async function setSecret(
  sql: Db,
  args: { name: string; value: string; ventureId?: string | null; key: Buffer; actorId: string },
): Promise<void> {
  if (!NAME.test(args.name)) throw new Error("Secret names use lower-case letters, digits, dot, dash and underscore");
  if (args.value.length === 0) throw new Error("A secret cannot be empty");
  const enc = encrypt(args.value, args.key);
  const venture = args.ventureId ?? null;
  const updated = await sql`
    update os.secrets set value_enc = ${enc}, rotated_at = now()
    where name = ${args.name} and venture_id is not distinct from ${venture}::uuid`;
  if (updated.count === 0) {
    await sql`insert into os.secrets (venture_id, name, value_enc) values (${venture}::uuid, ${args.name}, ${enc})`;
  }
  await recordAudit(sql, {
    actorType: "user", actorId: args.actorId, ventureId: venture, action: updated.count ? "secret.rotated" : "secret.created",
    entityType: "secret", entityId: args.name,
  });
}

export async function getSecret(sql: Db, args: { name: string; ventureId?: string | null; key: Buffer }): Promise<string | null> {
  const rows = await sql<{ value_enc: Buffer }[]>`
    select value_enc from os.secrets
    where name = ${args.name} and (venture_id = ${args.ventureId ?? null}::uuid or venture_id is null)
    order by venture_id nulls last limit 1`;
  return rows.length ? decrypt(rows[0].value_enc, args.key) : null;
}

export type SecretInfo = { name: string; venture_id: string | null; rotated_at: Date };

export async function listSecrets(sql: Db): Promise<SecretInfo[]> {
  return sql<SecretInfo[]>`select name, venture_id, rotated_at from os.secrets order by name`;
}

export async function deleteSecret(sql: Db, args: { name: string; ventureId?: string | null; actorId: string }): Promise<boolean> {
  const res = await sql`delete from os.secrets where name = ${args.name} and venture_id is not distinct from ${args.ventureId ?? null}::uuid`;
  if (res.count) {
    await recordAudit(sql, { actorType: "user", actorId: args.actorId, ventureId: args.ventureId ?? null, action: "secret.deleted", entityType: "secret", entityId: args.name });
  }
  return res.count > 0;
}
