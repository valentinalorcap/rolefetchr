import { ActionStatus, Engagement, Prisma, Source } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { NOT_EXPIRED } from "@/lib/queue";
import { searchTerms } from "@/lib/normalize";

export const PAGE_SIZE = 50;

// Default relevance floor: hide jobs that clearly don't fit (and unscored ones)
// unless the user explicitly asks to "show all". Keeps the views to real matches.
export const DEFAULT_MIN_SCORE = 30;

// Each date dimension (ingested / published) and the match/title dimensions
// have both directions.
export type SortKey =
  | "ingested" // newest ingested first (fetchedAt desc)
  | "ingested_asc" // oldest ingested first (fetchedAt asc)
  | "posted" // newest published first (postedAt desc)
  | "posted_asc" // oldest published first (postedAt asc)
  | "score" // best match first
  | "score_asc"; // lowest match first
// Date filters are day windows (1–30). The slider's right end means "any",
// which parses to null. Legacy hour values ("24h"/"48h") still resolve.
export const MAX_FRESH_DAYS = 30;

const SORT_KEYS = new Set<SortKey>([
  "ingested",
  "ingested_asc",
  "posted",
  "posted_asc",
  "score",
  "score_asc",
]);

const isScoreSort = (sort: SortKey) => sort === "score" || sort === "score_asc";

export type JobWithRelations = Prisma.JobGetPayload<{
  include: { score: true; action: true };
}>;

// The four tag buckets a job can be viewed by (canonical/display order —
// untagged first). "NONE" = no action row at all; "APPLIED" also covers the
// post-application stages (INTERVIEW/REJECTED).
export const STATUS_KEYS = ["NONE", "SAVED", "APPLIED", "NOT_INTERESTED"] as const;
export type StatusKey = (typeof STATUS_KEYS)[number];

// Engagement buckets: the four declared arrangements plus "NONE" (not declared).
export const ENGAGEMENT_KEYS = ["FULL_TIME", "PART_TIME", "CONTRACT", "FREELANCE", "NONE"] as const;
export type EngagementKey = (typeof ENGAGEMENT_KEYS)[number];

export interface JobFilters {
  sources: Source[];
  keyword: string | null;
  fresh: number | null; // published within N days (postedAt)
  ingested: number | null; // ingested within N days (fetchedAt)
  evaluated: number | null; // scored within N days (JobScore.evaluatedAt)
  remoteOnly: boolean;
  minScore: number | null;
  eligible: boolean | null; // null = any; true/false filter on JobScore.eligible
  // Which status buckets to show (multi-select, OR-ed). All four = no filter.
  statuses: StatusKey[];
  // Facet filters (multi-select, from the Filters drawer). Companies are
  // normalized keys; regions/countries OR together into one location clause.
  companies: string[];
  regions: string[]; // Region values, plus "Unspecified" (= region IS NULL)
  countries: string[];
  techs: string[];
  // Engagement buckets to show (multi-select, OR-ed). [] = no filter.
  engagements: EngagementKey[];
  sort: SortKey;
  take: number;
}

const csv = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

// "14d"/"14" → 14 days (clamped to 1–30); legacy "24h"/"48h" → 1/2 days.
const asDays = (v: string | undefined): number | null => {
  if (!v) return null;
  const m = /^(\d+)(d|h)?$/.exec(v.trim());
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  const days = m[2] === "h" ? Math.ceil(n / 24) : n;
  return days > 0 ? Math.min(days, MAX_FRESH_DAYS) : null;
};

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3600_000);

type RawParams = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Parse URL search params into validated job filters. Unknown values are ignored. */
export function parseJobFilters(params: RawParams): JobFilters {
  const validSources = new Set(Object.values(Source));
  const sources = (first(params.source) ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s): s is Source => validSources.has(s as Source));

  const sort = first(params.sort);
  const take = Number.parseInt(first(params.take) ?? "", 10);

  // Absent → default floor. Explicit "" or "0" → null (show everything).
  const rawMin = first(params.minScore);
  let minScore: number | null;
  if (rawMin === undefined) {
    minScore = DEFAULT_MIN_SCORE;
  } else {
    const n = Number.parseInt(rawMin, 10);
    minScore = Number.isFinite(n) && n > 0 ? n : null;
  }

  // Absent, or nothing valid in the list → all buckets (no status filter).
  const rawStatus = first(params.status);
  const parsedStatuses = (rawStatus ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s): s is StatusKey => (STATUS_KEYS as readonly string[]).includes(s));
  const statuses =
    parsedStatuses.length > 0
      ? STATUS_KEYS.filter((k) => parsedStatuses.includes(k))
      : [...STATUS_KEYS];

  const rawEligible = first(params.eligible);
  const eligible =
    rawEligible === "true" ? true : rawEligible === "false" ? false : null;

  return {
    sources,
    keyword: first(params.keyword)?.trim() || null,
    fresh: asDays(first(params.fresh)),
    ingested: asDays(first(params.ingested)),
    evaluated: asDays(first(params.evaluated)),
    remoteOnly: first(params.remote) === "true",
    minScore,
    eligible,
    statuses,
    companies: csv(first(params.company)).map((c) => c.toLowerCase()),
    regions: csv(first(params.region)),
    countries: csv(first(params.country)),
    techs: csv(first(params.tech)).map((t) => t.toLowerCase()),
    engagements: ENGAGEMENT_KEYS.filter((k) =>
      csv(first(params.engagement)).map((e) => e.toUpperCase()).includes(k),
    ),
    sort: sort && SORT_KEYS.has(sort as SortKey) ? (sort as SortKey) : "score",
    take: Number.isFinite(take) && take > 0 ? take : PAGE_SIZE,
  };
}

export function buildWhere(filters: JobFilters): Prisma.JobWhereInput {
  const where: Prisma.JobWhereInput = {};

  if (filters.sources.length > 0) where.source = { in: filters.sources };
  if (filters.remoteOnly) where.remote = true;

  if (filters.fresh) where.postedAt = { gte: daysAgo(filters.fresh) };
  if (filters.ingested) where.fetchedAt = { gte: daysAgo(filters.ingested) };

  // Accumulate every score-relation condition into one `score.is` (each of these
  // implies the job has a score, so unscored jobs drop out for these filters).
  const scoreIs: Prisma.JobScoreWhereInput = {};
  if (filters.minScore !== null) scoreIs.score = { gte: filters.minScore };
  if (filters.eligible !== null) scoreIs.eligible = filters.eligible;
  if (filters.evaluated) scoreIs.evaluatedAt = { gte: daysAgo(filters.evaluated) };
  const allStatuses = filters.statuses.length === STATUS_KEYS.length;

  if (Object.keys(scoreIs).length > 0) {
    where.score = { is: scoreIs };
  } else if (isScoreSort(filters.sort) && allStatuses) {
    // Match sorts rank scored jobs only; keep unscored out of those sorts. But
    // on a status-filtered view (e.g. Saved/Applied) we want every job you
    // flagged, scored or not — those must never hide an unscored saved job.
    where.score = { isNot: null };
  }

  // Every OR-shaped clause goes through AND so they compose instead of
  // overwriting each other (status buckets, location, keyword search).
  const and: Prisma.JobWhereInput[] = [];

  if (!allStatuses) {
    // OR the selected buckets. APPLIED covers the whole post-application
    // pipeline; NONE matches jobs with no action row.
    const or: Prisma.JobWhereInput[] = [];
    const actionStatuses: ActionStatus[] = [];
    for (const key of filters.statuses) {
      if (key === "NONE") or.push({ action: { is: null } });
      else if (key === "APPLIED")
        actionStatuses.push(
          ActionStatus.APPLIED,
          ActionStatus.INTERVIEW,
          ActionStatus.REJECTED,
        );
      else actionStatuses.push(key);
    }
    if (actionStatuses.length > 0)
      or.push({ action: { is: { status: { in: actionStatuses } } } });
    and.push({ OR: or });
  }

  if (filters.companies.length > 0)
    where.companyKey = { in: filters.companies };
  if (filters.techs.length > 0) where.techs = { hasSome: filters.techs };

  // Engagement: declared buckets match the column; NONE matches undeclared.
  if (filters.engagements.length > 0) {
    const or: Prisma.JobWhereInput[] = [];
    const declared = filters.engagements.filter((e): e is Engagement => e !== "NONE");
    if (declared.length > 0) or.push({ engagement: { in: declared } });
    if (filters.engagements.includes("NONE")) or.push({ engagement: null });
    and.push({ OR: or });
  }

  // Location: a selected region matches its whole bucket, a selected country
  // matches exactly; the two OR together ("Europe" + "Chile" is valid).
  if (filters.regions.length > 0 || filters.countries.length > 0) {
    const or: Prisma.JobWhereInput[] = [];
    const named = filters.regions.filter((r) => r !== "Unspecified");
    if (named.length > 0) or.push({ region: { in: named } });
    if (filters.regions.includes("Unspecified")) or.push({ region: null });
    if (filters.countries.length > 0)
      or.push({ country: { in: filters.countries } });
    and.push({ OR: or });
  }

  if (filters.keyword) {
    // Universal search: one box matches title, company, location, region,
    // country, techs, and tags — with Spanish country/region synonyms
    // ("alemania" also searches "germany").
    const or: Prisma.JobWhereInput[] = [];
    for (const term of searchTerms(filters.keyword)) {
      const contains = { contains: term, mode: "insensitive" as const };
      or.push(
        { title: contains },
        { company: contains },
        { location: contains },
        { region: contains },
        { country: contains },
        { techs: { has: term.toLowerCase() } },
        { tags: { has: term.toLowerCase() } },
      );
    }
    and.push({ OR: or });
  }

  if (and.length > 0) where.AND = and;

  return where;
}

function buildOrderBy(sort: SortKey): Prisma.JobOrderByWithRelationInput {
  switch (sort) {
    case "ingested_asc":
      return { fetchedAt: "asc" };
    case "posted":
      return { postedAt: "desc" };
    case "posted_asc":
      return { postedAt: "asc" };
    case "score":
    case "score_asc":
      // Match sorts. Unscored jobs are excluded from these in buildWhere (you
      // can't rank by a match that hasn't been computed).
      return { score: { score: sort === "score" ? "desc" : "asc" } };
    default:
      // "ingested" — newest by ingestion date (when it landed in the app), not
      // postedAt, which is unreliable for EMAIL/MANUAL jobs (defaults to now()).
      return { fetchedAt: "desc" };
  }
}

export interface JobListPage {
  jobs: JobWithRelations[];
  hasMore: boolean;
  total: number;
}

/**
 * Fetch a filtered, sorted page of jobs plus whether more exist (for "load
 * more"). `demoCode` scopes the query to a tenant (null = the owner's real
 * jobs); it's always enforced. `base` is a tab-level constraint that the URL
 * filters can't remove (e.g. "eligible 50+" for Best matches) — it's AND-ed
 * with the user's filters.
 */
export async function getJobs(
  filters: JobFilters,
  demoCode: string | null,
  base?: Prisma.JobWhereInput,
): Promise<JobListPage> {
  const userWhere = buildWhere(filters);
  const parts: Prisma.JobWhereInput[] = [{ demoCode }, NOT_EXPIRED, userWhere];
  if (base) parts.push(base);
  const where: Prisma.JobWhereInput = { AND: parts };

  const [rows, total] = await Promise.all([
    // Fetch one extra to detect a next page without a second count per filter.
    prisma.job.findMany({
      where,
      orderBy: buildOrderBy(filters.sort),
      take: filters.take + 1,
      include: { score: true, action: true },
    }),
    prisma.job.count({ where }),
  ]);

  const hasMore = rows.length > filters.take;
  return { jobs: hasMore ? rows.slice(0, filters.take) : rows, hasMore, total };
}

/** Cheap count for the header subtitle (no row fetch / includes), same scoping
 * and base as getJobs. Kept separate so the heavy list query can stream into a
 * Suspense boundary while the header renders immediately. */
export function countJobs(
  filters: JobFilters,
  demoCode: string | null,
  base?: Prisma.JobWhereInput,
): Promise<number> {
  const parts: Prisma.JobWhereInput[] = [{ demoCode }, NOT_EXPIRED, buildWhere(filters)];
  if (base) parts.push(base);
  return prisma.job.count({ where: { AND: parts } });
}

/** One job by id, scoped: returns null if it doesn't belong to `demoCode`, so a
 * demo visitor can't open the owner's (or another space's) job by guessing an id. */
export function getJobById(id: string, demoCode: string | null) {
  return prisma.job.findFirst({
    where: { id, demoCode },
    include: { score: true, action: true },
  });
}

// Tab-level base constraints (AND-ed with the user's filters in getJobs). These
// can't be removed via the filter bar — they define what the tab *is*.

/** Best matches: only scored jobs the agent flagged eligible. The score floor
 * (default 50+) comes from the filter bar's minScore so it stays adjustable. */
export const BEST_MATCHES_BASE: Prisma.JobWhereInput = {
  score: { is: { eligible: true } },
};

/** Freelance & contract: postings that declare independent or part-time work. */
export const FREELANCE_BASE: Prisma.JobWhereInput = {
  engagement: { in: [Engagement.PART_TIME, Engagement.CONTRACT, Engagement.FREELANCE] },
};
