import { Prisma, type Engagement, type WorkMode } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getScoringConfig } from "@/lib/cv-context";

// Decides which jobs are worth an external scoring pass, without an LLM:
// old postings expire, reappearing ones come back, and a title/location gate
// plus a daily limit keep the scoring queue small. The targeting itself lives
// in ScoringConfig.queueConfig (edited over MCP), never in the repository.
// With no config stored, every rule here is off.

const DAY_MS = 24 * 3600_000;

export const queueConfigSchema = z.object({
  maxAgeDays: z.number().int().min(1).max(365).default(30).describe("Jobs older than this expire: hidden from the lists and the scoring queue, never deleted."),
  reappearAfterDays: z.number().int().min(1).max(365).default(14).describe("An expired job comes back, unscored, when its source shows it again after at least this many days unseen."),
  dailyLimit: z.number().int().min(1).max(500).default(25).describe("Max jobs handed out for scoring per UTC day."),
  excludeTitles: z.array(z.string().trim().min(1)).default([]).describe("Words or phrases that always keep a title out of the queue."),
  excludeStacks: z.array(z.string().trim().min(1)).default([]).describe("Stack words that keep a title out unless it also names one of keepStacks."),
  keepStacks: z.array(z.string().trim().min(1)).default([]).describe("Stack words that override excludeStacks."),
  excludeCompanies: z.array(z.string().trim().min(1)).default([]).describe("Companies that are always out."),
  homeCountry: z.string().trim().min(1).optional().describe("Country where employment is in scope. Anywhere else only remote independent work (freelance, contract, part-time) is."),
  homeCity: z.string().trim().min(1).optional().describe("City required for hybrid/on-site jobs, which must not be independent work."),
  excludeCountries: z.array(z.string().trim().min(1)).default([]).describe("Countries that are always out."),
});
export type QueueConfig = z.infer<typeof queueConfigSchema>;

export interface QueueCandidate {
  title: string;
  company: string;
  location: string | null;
  country: string | null;
  workMode: WorkMode;
  engagement: Engagement | null;
  postedAt: Date;
  reactivatedAt: Date | null;
  /** The description mentions independent work; only counts when undeclared. */
  hintsIndependent?: boolean;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word match that also works for terms ending in symbols (c++, .net). */
export function mentions(text: string, terms: string[]): boolean {
  return terms.some((t) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escape(t)}(?![\\p{L}\\p{N}])`, "iu").test(text),
  );
}

const same = (a: string | null, b: string) => a?.toLowerCase() === b.toLowerCase();

const isIndependent = (e: Engagement | null) =>
  e === "FREELANCE" || e === "CONTRACT" || e === "PART_TIME";

/** Whether a job deserves a scoring pass under the configured gate. */
export function isQueueable(job: QueueCandidate, cfg: QueueConfig): boolean {
  if (mentions(job.title, cfg.excludeTitles)) return false;
  if (mentions(job.title, cfg.excludeStacks) && !mentions(job.title, cfg.keepStacks)) return false;
  if (mentions(job.company, cfg.excludeCompanies)) return false;
  if (cfg.excludeCountries.some((c) => same(job.country, c))) return false;

  if (!cfg.homeCountry && !cfg.homeCity) return true;

  const remote = job.workMode === "REMOTE";
  const independent = isIndependent(job.engagement) || (!job.engagement && !!job.hintsIndependent);
  if (remote && independent) return true;
  if (independent) return false;
  // Employment: in the home city, or remote within the home country.
  const inCity = !!cfg.homeCity && mentions(job.location ?? "", [cfg.homeCity]);
  const inCountry = !!cfg.homeCountry && same(job.country, cfg.homeCountry);
  return inCity || (inCountry && (remote || !cfg.homeCity));
}

const ageRef = (job: QueueCandidate) => (job.reactivatedAt ?? job.postedAt).getTime();

/**
 * Wording that suggests independent work when nothing was declared. It only
 * admits a job to the queue: the engagement column is still set from explicit
 * signals alone.
 */
const INDEPENDENT_HINTS = [
  "freelance", "independent contractor", "contract role", "contract position",
  "month contract", "b2b contract", "contractor agreement", "per hour", "/hour", "/hr", "hourly rate",
];

export const newestFirst = (a: QueueCandidate, b: QueueCandidate) => ageRef(b) - ageRef(a);

/**
 * Keep one job per fingerprint (the first, so sort before calling) and none
 * whose fingerprint is in `done`: the same ad reposted is read only once.
 */
export function dedupeQueue<T extends { fingerprint: string | null }>(jobs: T[], done: Iterable<string> = []): T[] {
  const seen = new Set(done);
  return jobs.filter((j) => {
    if (!j.fingerprint) return true;
    if (seen.has(j.fingerprint)) return false;
    seen.add(j.fingerprint);
    return true;
  });
}

/** Stored queue config (validated), or null when unset / unreadable. */
export async function getQueueConfig(): Promise<QueueConfig | null> {
  const { queueConfig } = await getScoringConfig();
  if (queueConfig == null) return null;
  const parsed = queueConfigSchema.safeParse(queueConfig);
  return parsed.success ? parsed.data : null;
}

/** Replace the stored queue config (null turns every queue rule off). */
export async function updateQueueConfig(config: QueueConfig | null) {
  await getScoringConfig(); // ensure the singleton row exists
  return prisma.scoringConfig.update({
    where: { id: 1 },
    data: { queueConfig: config ?? Prisma.DbNull },
  });
}

/** Jobs a list may show: not expired, or kept because the user acted on them. */
export const NOT_EXPIRED: Prisma.JobWhereInput = {
  OR: [{ expiredAt: null }, { action: { isNot: null } }],
};

/** Expire the owner's old, untouched jobs. Returns how many expired. */
export async function expireOldJobs(now = new Date()): Promise<number> {
  const cfg = await getQueueConfig();
  if (!cfg) return 0;
  const cutoff = new Date(now.getTime() - cfg.maxAgeDays * DAY_MS);
  const { count } = await prisma.job.updateMany({
    where: {
      demoCode: null,
      expiredAt: null,
      action: { is: null },
      OR: [{ reactivatedAt: null, postedAt: { lt: cutoff } }, { reactivatedAt: { lt: cutoff } }],
    },
    data: { expiredAt: now },
  });
  return count;
}

/**
 * Bring back the expired jobs among `where` that had been unseen long enough,
 * dropping their old score. Must run before lastSeenAt is bumped. The gap is
 * what tells a reposted job from one a feed simply never takes down.
 */
export async function reactivateJobs(where: Prisma.JobWhereInput, now = new Date()): Promise<number> {
  const cfg = await getQueueConfig();
  if (!cfg) return 0;
  const unseenSince = new Date(now.getTime() - cfg.reappearAfterDays * DAY_MS);
  const back = await prisma.job.findMany({
    where: {
      AND: [
        where,
        { demoCode: null, expiredAt: { not: null }, fetchedAt: { lt: unseenSince } },
        { OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: unseenSince } }] },
      ],
    },
    select: { id: true },
  });
  if (back.length === 0) return 0;
  const ids = back.map((j) => j.id);
  await prisma.$transaction([
    prisma.jobScore.deleteMany({ where: { jobId: { in: ids } } }),
    prisma.job.updateMany({ where: { id: { in: ids } }, data: { expiredAt: null, reactivatedAt: now } }),
  ]);
  return ids.length;
}

export interface QueueSlice {
  ids: string[];
  remaining: number;
  leftToday: number;
}

/** Ids to score next, in order, within today's remaining allowance. */
export async function nextInQueue(
  where: Prisma.JobWhereInput,
  cfg: QueueConfig,
  limit: number,
  now = new Date(),
): Promise<QueueSlice> {
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const [candidates, hinted, scoredToday, scored] = await Promise.all([
    prisma.job.findMany({
      where: { AND: [where, { expiredAt: null }] },
      select: {
        id: true, fingerprint: true, title: true, company: true, location: true, country: true, workMode: true,
        engagement: true, postedAt: true, reactivatedAt: true,
      },
    }),
    prisma.job.findMany({
      where: {
        AND: [where, { expiredAt: null, engagement: null }],
        OR: INDEPENDENT_HINTS.map((h) => ({ description: { contains: h, mode: "insensitive" as const } })),
      },
      select: { id: true },
    }),
    prisma.jobScore.count({ where: { evaluatedAt: { gte: dayStart }, job: { demoCode: null } } }),
    prisma.job.findMany({
      where: { demoCode: null, expiredAt: null, score: { isNot: null }, fingerprint: { not: null } },
      select: { fingerprint: true },
      distinct: ["fingerprint"],
    }),
  ]);
  const hints = new Set(hinted.map((j) => j.id));
  const queue = dedupeQueue(
    candidates.map((j) => ({ ...j, hintsIndependent: hints.has(j.id) })).filter((j) => isQueueable(j, cfg)).sort(newestFirst),
    scored.map((s) => s.fingerprint as string),
  );
  const leftToday = Math.max(0, cfg.dailyLimit - scoredToday);
  return {
    ids: queue.slice(0, Math.min(limit, leftToday)).map((j) => j.id),
    remaining: queue.length,
    leftToday,
  };
}
