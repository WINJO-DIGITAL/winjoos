/**
 * Creates the first owner account. The password is read from OWNER_PASSWORD or typed in (hidden); it is never taken
 * from the command line, where it would land in shell history.
 *   npm run owner:create -- --email you@winjodigital.co.uk --name "Your Name"
 * Two-step sign-in is set up at first sign-in.
 */
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { createPool } from "@/lib/db";
import { createUser } from "@/modules/platform";

const { values } = parseArgs({ options: { email: { type: "string" }, name: { type: "string" }, venture: { type: "string", default: "winjo-digital" } } });
if (!values.email || !values.name) {
  console.error('Usage: npm run owner:create -- --email you@example.com --name "Your Name"');
  process.exit(1);
}

async function readHidden(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const output = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
  output._writeToOutput = (s: string) => output.output.write(s.includes(prompt) ? s : "");
  const answer = await new Promise<string>((resolve) => rl.question(prompt, resolve));
  rl.close();
  process.stdout.write("\n");
  return answer;
}

const password = process.env.OWNER_PASSWORD ?? (await readHidden("Password (12+ characters): "));
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL.");
  process.exit(1);
}
const pool = createPool(url, { max: 1 });
try {
  const id = await createUser(pool, { email: values.email, displayName: values.name, password, ventureSlug: values.venture!, role: "owner", actor: { type: "system" } });
  console.log(`Owner created (${id}). Sign in to set up two-step sign-in.`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
