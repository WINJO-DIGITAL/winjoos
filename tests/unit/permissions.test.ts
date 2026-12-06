import { describe, expect, it } from "vitest";
import { ACTIONS, ROLES, assertCan, can, PermissionDenied, type Action, type Role } from "@/modules/platform";

// The full expected matrix, written out by hand. If a role or action is added, this test fails until it is decided.
const CRM_ALL = ["crm.view", "crm.edit", "crm.merge", "crm.import", "crm.export"] as const;
const EXPECTED: Record<Role, Action[]> = {
  owner: ["system.view", "system.operate", "audit.view", "users.manage", "secrets.manage", "venture.settings", ...CRM_ALL],
  admin: ["system.view", "system.operate", "audit.view", "users.manage", "venture.settings", ...CRM_ALL],
  sales: ["crm.view", "crm.edit", "crm.merge"],
  marketing: ["crm.view", "crm.edit"],
  viewer: ["crm.view"],
};

describe("permission matrix", () => {
  it("covers every role and action exactly as decided", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...ROLES].sort());
    for (const role of ROLES) {
      for (const action of ACTIONS) {
        expect(can(role, action), `${role} → ${action}`).toBe(EXPECTED[role].includes(action));
      }
    }
  });

  it("refuses everything without a role", () => {
    for (const action of ACTIONS) {
      expect(can(null, action)).toBe(false);
      expect(can(undefined, action)).toBe(false);
    }
  });

  it("only the owner manages secrets", () => {
    expect(ROLES.filter((r) => can(r, "secrets.manage"))).toEqual(["owner"]);
  });

  it("assertCan throws PermissionDenied", () => {
    expect(() => assertCan("viewer", "system.view")).toThrow(PermissionDenied);
    expect(() => assertCan("owner", "system.view")).not.toThrow();
  });
});
