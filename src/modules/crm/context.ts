import { assertCan, type Action, type Role } from "@/modules/platform";

/**
 * Who is acting, and in which venture. A person carries their role and every service checks it; system work (the
 * worker, website ingest, import jobs) runs with the authority the person who started it already had.
 */
export type Actor =
  | { type: "user"; id: string; role: Role }
  | { type: "system" | "integration"; id: string };

export type Ctx = { ventureId: string; actor: Actor };

export function need(ctx: Ctx, action: Action): void {
  if (ctx.actor.type === "user") assertCan(ctx.actor.role, action);
}

/** How the actor is written into history columns such as `changed_by` and `created_by`. */
export function actorLabel(actor: Actor): string {
  return `${actor.type}:${actor.id}`;
}

export class NotFound extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = "NotFound";
  }
}

/** A problem with what the person entered, with a message fit to show them. */
export class InvalidInput extends Error {
  constructor(message: string, readonly field?: string) {
    super(message);
    this.name = "InvalidInput";
  }
}
