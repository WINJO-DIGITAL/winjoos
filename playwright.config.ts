import { existsSync, readFileSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

const statePath = new URL("./tests/e2e/.state.json", import.meta.url);
if (!existsSync(statePath)) throw new Error("Run `npm run e2e` (it prepares the database first).");
const state = JSON.parse(readFileSync(statePath, "utf8"));
const PORT = 3100;

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "**/*.e2e.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  globalTeardown: "./tests/e2e/teardown.ts",
  use: { baseURL: `http://localhost:${PORT}`, trace: "off" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
  ],
  webServer: {
    command: `npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}/api/health`,
    timeout: 60_000,
    reuseExistingServer: false,
    env: {
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      DATABASE_URL: state.databaseUrl,
      WINJO_OS_DATA_KEY: state.dataKey,
      CRON_SECRET: state.cronSecret,
    },
  },
});
