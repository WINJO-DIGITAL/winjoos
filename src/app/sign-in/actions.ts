"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { db } from "@/lib/db";
import { dataKey } from "@/lib/env";
import { log } from "@/lib/log";
import { encrypt } from "@/lib/crypto";
import { cookies } from "next/headers";
import { confirmTotpSetup, signIn, signOut, verifySecondFactor } from "@/modules/platform";
import { CODES_COOKIE } from "@/server/flash";
import { clearSessionCookie, requestMeta, sessionToken, setSessionCookie } from "@/server/session";

export type FormState = { error?: string };

const credentials = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(256) });

export async function signInAction(_prev: FormState, form: FormData): Promise<FormState> {
  const parsed = credentials.safeParse({ email: form.get("email"), password: form.get("password") });
  if (!parsed.success) return { error: "Enter your email address and password." };
  let result;
  try {
    result = await signIn(db(), { ...parsed.data, ...(await requestMeta()) });
  } catch (err) {
    log.error("auth.sign_in_error", { error: err });
    return { error: "Sign-in is unavailable right now. Try again shortly." };
  }
  if (!result.ok) {
    if (result.reason === "locked") return { error: "This account is locked after too many attempts. Try again later." };
    if (result.reason === "rate_limited") return { error: "Too many attempts from this network. Wait 15 minutes." };
    return { error: "That email and password do not match." };
  }
  await setSessionCookie(result.token, "pending");
  redirect(result.stage === "mfa_setup" ? "/sign-in/setup" : "/sign-in/verify");
}

const code = z.string().trim().min(6).max(20);

export async function confirmSetupAction(_prev: FormState, form: FormData): Promise<FormState> {
  const parsed = code.safeParse(form.get("code"));
  if (!parsed.success) return { error: "Enter the 6-digit code from your authenticator app." };
  const token = await sessionToken();
  if (!token) redirect("/sign-in");
  const result = await confirmTotpSetup(db(), dataKey(), token, parsed.data, await requestMeta());
  if (!result.ok) {
    if (result.reason === "expired") redirect("/sign-in");
    return { error: "That code did not match. Check the time on your phone and try the newest code." };
  }
  await setSessionCookie(result.token, "active");
  (await cookies()).set(CODES_COOKIE, encrypt(JSON.stringify(result.recoveryCodes), dataKey()).toString("base64url"), {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/sign-in/recovery-codes", maxAge: 300,
  });
  redirect("/sign-in/recovery-codes");
}

export async function verifyAction(_prev: FormState, form: FormData): Promise<FormState> {
  const parsed = code.safeParse(form.get("code"));
  if (!parsed.success) return { error: "Enter a 6-digit code or a recovery code." };
  const token = await sessionToken();
  if (!token) redirect("/sign-in");
  const result = await verifySecondFactor(db(), dataKey(), token, parsed.data, await requestMeta());
  if (!result.ok) {
    if (result.reason === "expired") redirect("/sign-in");
    if (result.reason === "locked") return { error: "This account is locked after too many attempts. Try again later." };
    return { error: "That code did not work. Codes change every 30 seconds and each can be used once." };
  }
  await setSessionCookie(result.token, "active");
  redirect("/system");
}

export async function signOutAction(): Promise<void> {
  const token = await sessionToken();
  if (token) await signOut(db(), token);
  await clearSessionCookie();
  redirect("/sign-in");
}
