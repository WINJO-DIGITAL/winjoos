import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { can, getSession, type Action, type RequestMeta, type SessionInfo } from "@/modules/platform";

/** The session cookie: httpOnly, Secure in production, SameSite=Lax, scoped to the whole app. */
export const SESSION_COOKIE = "wos_session";

export async function sessionToken(): Promise<string | null> {
  return (await cookies()).get(SESSION_COOKIE)?.value ?? null;
}

export async function setSessionCookie(token: string, stage: "pending" | "active"): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: stage === "active" ? 7 * 86_400 : 10 * 60,
  });
}

export async function clearSessionCookie(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
}

export async function requestMeta(): Promise<RequestMeta> {
  const h = await headers();
  return { ip: h.get("x-forwarded-for") ?? h.get("x-real-ip"), userAgent: h.get("user-agent") };
}

export async function currentSession(): Promise<SessionInfo | null> {
  return getSession(db(), await sessionToken());
}

/** For pages behind sign-in. Pending sessions are sent to finish their second factor. */
export async function requireActive(action?: Action): Promise<SessionInfo> {
  const session = await currentSession();
  if (!session) redirect("/sign-in");
  if (session.stage === "mfa_setup") redirect("/sign-in/setup");
  if (session.stage === "mfa_verify") redirect("/sign-in/verify");
  if (action && !can(session.role, action)) redirect("/forbidden");
  return session;
}
