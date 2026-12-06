import type { Pool } from "@/lib/db";
import type { Ctx } from "@/modules/crm";
import type { Role } from "@/modules/platform";

export async function ventureId(pool: Pool, slug = "winjo-digital"): Promise<string> {
  const [v] = await pool<{ id: string }[]>`select id::text from os.ventures where slug = ${slug}`;
  return v.id;
}

let n = 0;
/** A user with a membership, inserted directly (sign-in is tested elsewhere). */
export async function userCtx(pool: Pool, role: Role, name = `Test ${role}`): Promise<Ctx & { userId: string }> {
  const vid = await ventureId(pool);
  const [u] = await pool<{ id: string }[]>`
    insert into os.users (email, display_name, password_hash)
    values (${`${role}${++n}-${Date.now()}@crm.test`}, ${name}, 'not-a-real-hash') returning id::text`;
  await pool`insert into os.memberships (user_id, venture_id, role) values (${u.id}, ${vid}, ${role})`;
  return { ventureId: vid, actor: { type: "user", id: u.id, role }, userId: u.id };
}
