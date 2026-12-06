import { redirect } from "next/navigation";
import { currentSession } from "@/server/session";
import { VerifyForm } from "../forms";

export const metadata = { title: "Two-step sign-in" };
export const dynamic = "force-dynamic";

export default async function VerifyPage() {
  const session = await currentSession();
  if (!session) redirect("/sign-in");
  if (session.stage === "active") redirect("/system");
  if (session.stage === "mfa_setup") redirect("/sign-in/setup");
  return (
    <main className="auth">
      <div className="auth-card">
        <div className="brand">WINJO OS</div>
        <h1>Two-step sign-in</h1>
        <VerifyForm />
      </div>
    </main>
  );
}
