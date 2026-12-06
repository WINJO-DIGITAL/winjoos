import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { safeEqual } from "@/lib/crypto";
import { log } from "@/lib/log";
import { runTick } from "@/modules/platform";
import { appRegistry } from "@/server/registry";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Called by Vercel Cron every minute with `Authorization: Bearer $CRON_SECRET`. Anything else is refused. */
export async function GET(request: NextRequest) {
  const header = request.headers.get("authorization") ?? "";
  if (!safeEqual(header, `Bearer ${env().CRON_SECRET}`)) {
    return NextResponse.json({ error: "unauthorised" }, { status: 401 });
  }
  try {
    const result = await runTick(db(), appRegistry(), { driver: "cron", budgetMs: 50_000 });
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    log.error("worker.cron_failed", { error: err });
    return NextResponse.json({ error: "tick failed" }, { status: 500 });
  }
}
