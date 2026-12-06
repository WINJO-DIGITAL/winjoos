import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { checkHealth } from "@/modules/platform";

export const dynamic = "force-dynamic";

/** Public liveness check for uptime monitors: status only, no detail. Detail is on the signed-in System page. */
export async function GET() {
  try {
    const health = await checkHealth(db());
    return NextResponse.json({ status: health.status }, { status: health.status === "down" ? 503 : 200, headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ status: "down" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
