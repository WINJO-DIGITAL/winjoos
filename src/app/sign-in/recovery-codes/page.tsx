import Link from "next/link";
import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { dataKey } from "@/lib/env";
import { remainingRecoveryCodes } from "@/modules/platform";
import { requireActive } from "@/server/session";
import { CODES_COOKIE } from "@/server/flash";

export const metadata = { title: "Recovery codes" };
export const dynamic = "force-dynamic";

function readCodes(raw: string | undefined): string[] | null {
  if (!raw) return null;
  try {
    const codes = JSON.parse(decrypt(Buffer.from(raw, "base64url"), dataKey()));
    return Array.isArray(codes) ? codes.map(String) : null;
  } catch {
    return null;
  }
}

export default async function RecoveryCodesPage() {
  const session = await requireActive();
  const codes = readCodes((await cookies()).get(CODES_COOKIE)?.value);
  const remaining = await remainingRecoveryCodes(db(), session.user.id);
  return (
    <main className="auth">
      <div className="auth-card">
        <div className="brand">WINJO OS</div>
        {codes ? (
          <>
            <p className="alert ok" role="status">Two-step sign-in is on.</p>
            <h1>Save your recovery codes</h1>
            <p className="lede">Each code signs you in once if you lose your phone. They are shown only for the next few minutes: store them somewhere safe, away from this device.</p>
            <ul className="codes" data-testid="recovery-codes">
              {codes.map((c) => <li key={c}>{c}</li>)}
            </ul>
          </>
        ) : (
          <>
            <h1>Recovery codes</h1>
            <p className="lede">Your codes were shown once, when you turned on two-step sign-in. You have {remaining} unused.</p>
          </>
        )}
        <Link className="button" href="/system">Continue</Link>
      </div>
    </main>
  );
}
