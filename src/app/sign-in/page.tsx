import { redirect } from "next/navigation";
import { currentSession } from "@/server/session";
import { SignInForm } from "./forms";

export const metadata = { title: "Sign in" };
export const dynamic = "force-dynamic";

export default async function SignInPage() {
  const session = await currentSession();
  if (session?.stage === "active") redirect("/system");
  return (
    <main className="auth">
      <div className="auth-card">
        <div className="brand">WINJO OS</div>
        <h1>Sign in</h1>
        <p className="lede">For WINJO Digital staff.</p>
        <SignInForm />
      </div>
    </main>
  );
}
