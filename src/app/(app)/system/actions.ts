"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { retryDead, runTick } from "@/modules/platform";
import { appRegistry } from "@/server/registry";
import { requireActive } from "@/server/session";

export async function retryJobAction(form: FormData): Promise<void> {
  const session = await requireActive("system.operate");
  const id = z.string().uuid().parse(form.get("jobId"));
  await retryDead(db(), id, session.user.id);
  revalidatePath("/system");
}

export async function runTickAction(): Promise<void> {
  await requireActive("system.operate");
  await runTick(db(), appRegistry(), { driver: "manual", budgetMs: 20_000 });
  revalidatePath("/system");
}
