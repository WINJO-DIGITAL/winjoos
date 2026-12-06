import { readFileSync } from "node:fs";
import { stopLocalPostgres } from "../support/local-postgres";

export default function teardown() {
  const state = JSON.parse(readFileSync(new URL("./.state.json", import.meta.url), "utf8"));
  if (state.pgDir) stopLocalPostgres(state.pgDir);
}
