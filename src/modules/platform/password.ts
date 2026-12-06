import { hash, verify } from "@node-rs/argon2";

/** argon2id with 64 MiB memory and 3 passes: OWASP's current guidance, and about 100 ms on a server. */
const OPTIONS = { memoryCost: 65_536, timeCost: 3, parallelism: 1, outputLen: 32 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  try {
    return await verify(stored, password);
  } catch {
    return false;
  }
}

/** Used when the email is unknown, so a wrong email takes as long as a wrong password. */
let dummy: Promise<string> | undefined;
export function dummyHash(): Promise<string> {
  dummy ??= hash("winjo-os-timing-equaliser", OPTIONS);
  return dummy;
}
