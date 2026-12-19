import type { Engagement, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { fetchLinkedInPosting } from "@/lib/description-fetch";
import { isLeadDescription, isLowInformation } from "@/lib/format";

// Fills Job.engagement from the employment type LinkedIn declares on the
// posting. Alert emails don't carry it, and the scoring queue depends on it.

const TYPES: Record<string, Engagement> = {
  "full-time": "FULL_TIME",
  "part-time": "PART_TIME",
  contract: "CONTRACT",
  temporary: "CONTRACT",
};

/** LinkedIn's employment type as an engagement; null for "Other" and the like. */
export function engagementFromLinkedIn(type: string | null): Engagement | null {
  return (type && TYPES[type.trim().toLowerCase()]) || null;
}

export interface EngagementCheckResult {
  checked: number;
  declared: number;
  closed: number;
  blocked: boolean;
  remaining: number;
}

/** Check postings newest first until the budget runs out or LinkedIn refuses. */
export async function checkUndeclaredEngagements({
  budgetMs,
  pauseMs = 1500,
}: {
  budgetMs: number;
  pauseMs?: number;
}): Promise<EngagementCheckResult> {
  const deadline = Date.now() + budgetMs;
  const where: Prisma.JobWhereInput = {
    demoCode: null,
    expiredAt: null,
    score: null,
    workMode: "REMOTE",
    engagement: null,
    engagementCheckedAt: null,
    sourceUrl: { contains: "linkedin.com" },
  };
  const jobs = await prisma.job.findMany({
    where,
    orderBy: { fetchedAt: "desc" },
    take: Math.ceil(budgetMs / pauseMs),
    select: { id: true, sourceUrl: true, description: true },
  });
  const result = { checked: 0, declared: 0, closed: 0, blocked: false };

  for (const job of jobs) {
    if (Date.now() >= deadline) break;
    const posting = await fetchLinkedInPosting(job.sourceUrl);
    if (posting.status === "blocked") {
      result.blocked = true;
      break;
    }
    const now = new Date();
    const data: Prisma.JobUpdateInput = { engagementCheckedAt: now };
    if (posting.status === "gone") {
      data.expiredAt = now;
      result.closed++;
    } else if (posting.status === "ok") {
      const engagement = engagementFromLinkedIn(posting.employmentType);
      if (engagement) {
        data.engagement = engagement;
        result.declared++;
      }
      // The same read carries the posting itself: keep it if there was none.
      const missing = !job.description.trim() || isLeadDescription(job.description);
      if (missing && posting.description && !isLowInformation(posting.description)) {
        data.description = posting.description;
        data.descriptionUnverified = false;
      }
    }
    await prisma.job.update({ where: { id: job.id }, data });
    result.checked++;
    await new Promise((r) => setTimeout(r, pauseMs));
  }
  return { ...result, remaining: await prisma.job.count({ where }) };
}
