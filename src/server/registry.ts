import { registerCrm } from "@/modules/crm";
import { createRegistry, registerMaintenance, type Registry } from "@/modules/platform";

/** Every module registers its job handlers and event subscribers here. One registry per process. */
let registry: Registry | undefined;

export function appRegistry(): Registry {
  if (!registry) {
    registry = createRegistry();
    registerMaintenance(registry);
    registerCrm(registry);
  }
  return registry;
}
