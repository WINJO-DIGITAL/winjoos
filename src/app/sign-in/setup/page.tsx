import QRCode from "qrcode";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { dataKey } from "@/lib/env";
import { beginTotpSetup } from "@/modules/platform";
import { currentSession, sessionToken } from "@/server/session";
import { SetupForm } from "../forms";

export const metadata = { title: "Set up two-step sign-in" };
export const dynamic = "force-dynamic";

export default async function SetupPage() {
  const session = await currentSession();
  if (!session) redirect("/sign-in");
  if (session.stage === "active") redirect("/system");
  if (session.stage === "mfa_verify") redirect("/sign-in/verify");
  const setup = await beginTotpSetup(db(), dataKey(), (await sessionToken())!);
  if (!setup) redirect("/sign-in");
  const qr = await QRCode.toDataURL(setup.uri, { margin: 1, width: 200 });
  return (
    <main className="auth">
      <div className="auth-card">
        <div className="brand">WINJO OS</div>
        <h1>Set up two-step sign-in</h1>
        <p className="lede">Every WINJO OS account needs an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, …). Scan the code, then enter the 6 digits it shows.</p>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="qr" src={qr} alt="QR code for your authenticator app" />
        <p className="muted">Can’t scan? Enter this key by hand:</p>
        <p className="secret mono" data-testid="totp-secret">{setup.secret}</p>
        <SetupForm />
      </div>
    </main>
  );
}
