import Link from "next/link";

export const metadata = { title: "Not allowed" };

export default function Forbidden() {
  return (
    <main className="auth">
      <div className="auth-card">
        <div className="brand">WINJO OS</div>
        <h1>Not allowed</h1>
        <p className="lede">Your role does not include this page. Ask an owner if you need access.</p>
        <Link href="/sign-in">Back</Link>
      </div>
    </main>
  );
}
