/**
 * Who may do what, per venture. Every service checks `can()` before acting; the UI hides what `can()` refuses, but
 * the service check is the one that counts. Actions are added phase by phase, never as placeholders.
 */
export const ROLES = ["owner", "admin", "sales", "marketing", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const ACTIONS = [
  "system.view", // health, queue, worker status
  "system.operate", // retry dead jobs, run a tick by hand
  "audit.view",
  "users.manage",
  "secrets.manage",
  "venture.settings", // pipelines, custom fields
  "crm.view",
  "crm.edit", // create and change organisations, people, deals, notes, tasks, appointments
  "crm.merge",
  "crm.import", // bulk personal data in
  "crm.export", // bulk personal data out
] as const;
export type Action = (typeof ACTIONS)[number];

const MATRIX: Record<Action, readonly Role[]> = {
  "system.view": ["owner", "admin"],
  "system.operate": ["owner", "admin"],
  "audit.view": ["owner", "admin"],
  "users.manage": ["owner", "admin"],
  "secrets.manage": ["owner"],
  "venture.settings": ["owner", "admin"],
  "crm.view": ["owner", "admin", "sales", "marketing", "viewer"],
  "crm.edit": ["owner", "admin", "sales", "marketing"],
  "crm.merge": ["owner", "admin", "sales"],
  "crm.import": ["owner", "admin"],
  "crm.export": ["owner", "admin"],
};

export function can(role: Role | null | undefined, action: Action): boolean {
  return role != null && MATRIX[action].includes(role);
}

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export class PermissionDenied extends Error {
  constructor(readonly action: Action) {
    super(`Not allowed: ${action}`);
    this.name = "PermissionDenied";
  }
}

export function assertCan(role: Role | null | undefined, action: Action): void {
  if (!can(role, action)) throw new PermissionDenied(action);
}
