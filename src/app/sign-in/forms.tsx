"use client";

import { useActionState } from "react";
import { confirmSetupAction, signInAction, verifyAction, type FormState } from "./actions";

const initial: FormState = {};

function ErrorBox({ state }: { state: FormState }) {
  return state.error ? <p className="alert error" role="alert">{state.error}</p> : null;
}

export function SignInForm() {
  const [state, action, pending] = useActionState(signInAction, initial);
  return (
    <form action={action} className="stack">
      <ErrorBox state={state} />
      <label>Email address<input type="email" name="email" autoComplete="username" required /></label>
      <label>Password<input type="password" name="password" autoComplete="current-password" required /></label>
      <button type="submit" disabled={pending}>{pending ? "Checking…" : "Continue"}</button>
    </form>
  );
}

export function SetupForm() {
  const [state, action, pending] = useActionState(confirmSetupAction, initial);
  return (
    <form action={action} className="stack">
      <ErrorBox state={state} />
      <label>6-digit code<input type="text" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,8}" required /></label>
      <button type="submit" disabled={pending}>{pending ? "Checking…" : "Turn on two-step sign-in"}</button>
    </form>
  );
}

export function VerifyForm() {
  const [state, action, pending] = useActionState(verifyAction, initial);
  return (
    <form action={action} className="stack">
      <ErrorBox state={state} />
      <label>Code from your authenticator app<input type="text" name="code" autoComplete="one-time-code" required autoFocus /></label>
      <p className="muted">Lost your phone? Enter one of your recovery codes instead.</p>
      <button type="submit" disabled={pending}>{pending ? "Checking…" : "Sign in"}</button>
    </form>
  );
}
