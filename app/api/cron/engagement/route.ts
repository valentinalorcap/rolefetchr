import { NextResponse } from "next/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { checkUndeclaredEngagements } from "@/lib/engagement-check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Reads the declared engagement of a small batch of postings that lack it. */
export async function GET(req: Request) {
  if (!isCronAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({ ok: true, ...(await checkUndeclaredEngagements({ budgetMs: 35_000 })) });
}
