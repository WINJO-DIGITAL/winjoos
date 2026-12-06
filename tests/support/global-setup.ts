import type { TestProject } from "vitest/node";
import { startLocalPostgres } from "./local-postgres";

declare module "vitest" {
  export interface ProvidedContext { adminUrl: string }
}

export default async function setup(project: TestProject) {
  if (process.env.TEST_ADMIN_DATABASE_URL) {
    project.provide("adminUrl", process.env.TEST_ADMIN_DATABASE_URL);
    return;
  }
  const pg = await startLocalPostgres();
  project.provide("adminUrl", pg.adminUrl);
  return () => pg.stop();
}
