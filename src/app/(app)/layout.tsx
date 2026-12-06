import Link from "next/link";
import { requireActive } from "@/server/session";
import { signOutAction } from "../sign-in/actions";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await requireActive();
  return (
    <div className="shell">
      <header className="topbar">
        <nav aria-label="Main">
          <Link href="/system"><strong>WINJO OS</strong></Link>
          <Link href="/system">System</Link>
        </nav>
        <div className="row">
          <span className="who">{session.user.displayName} · {session.role ?? "no role"}</span>
          <form action={signOutAction}><button type="submit">Sign out</button></form>
        </div>
      </header>
      {children}
    </div>
  );
}
