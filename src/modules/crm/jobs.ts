import { enqueue, handle, PermanentJobError, type Registry } from "@/modules/platform";
import { scanRecentForDuplicates } from "./duplicates";
import { processImport } from "./importer";
import { ingestAllVentures } from "./website-ingest";

/** The CRM's background work. */
export function registerCrm(registry: Registry): void {
  handle(registry, "crm.website_ingest", async (_payload, { pool }) => {
    await ingestAllVentures(pool);
  });

  handle(registry, "crm.duplicate_scan", async (_payload, { pool }) => {
    const ventures = await pool<{ id: string }[]>`select id::text from os.ventures`;
    for (const v of ventures) await scanRecentForDuplicates(pool, v.id);
  });

  // A big import continues in follow-up jobs, each picking up where the last stopped.
  handle(registry, "crm.import_process", async (payload, { pool }) => {
    const importId = typeof payload.import_id === "string" ? payload.import_id : null;
    if (!importId) throw new PermanentJobError("import_id missing");
    const finished = await processImport(pool, importId, 35_000);
    if (!finished) {
      const [{ n }] = await pool<{ n: number }[]>`select count(*)::int as n from os.import_rows where import_id = ${importId} and outcome is not null`;
      await enqueue(pool, { queue: "crm.import_process", payload, idempotencyKey: `import:${importId}:${n}`, priority: 4 });
    }
  });
}
