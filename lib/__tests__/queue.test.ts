import { describe, expect, it } from "vitest";
import { dedupeQueue, isQueueable, mentions, newestFirst, queueConfigSchema, type QueueCandidate } from "@/lib/queue";

const cfg = queueConfigSchema.parse({
  excludeTitles: ["staff"],
  excludeStacks: ["java", "c++", ".net"],
  keepStacks: ["angular"],
  excludeCompanies: ["Gigs"],
  homeCountry: "Germany",
  homeCity: "Berlin",
  excludeCountries: ["Canada"],
});

const job = (over: Partial<QueueCandidate> = {}): QueueCandidate => ({
  title: "Software Engineer",
  company: "Acme",
  location: "Germany",
  country: "Germany",
  workMode: "REMOTE",
  engagement: null,
  postedAt: new Date("2026-01-10"),
  reactivatedAt: null,
  ...over,
});

describe("mentions", () => {
  it("matches whole words only, including terms with symbols", () => {
    expect(mentions("Java Developer", ["java"])).toBe(true);
    expect(mentions("JavaScript Developer", ["java"])).toBe(false);
    expect(mentions("Senior C++ Engineer", ["c++"])).toBe(true);
    expect(mentions("Desarrollador/a .NET", [".net"])).toBe(true);
  });
});

describe("isQueueable", () => {
  it("drops excluded titles and keeps senior ones", () => {
    expect(isQueueable(job({ title: "Staff Engineer" }), cfg)).toBe(false);
    expect(isQueueable(job({ title: "Senior Engineer" }), cfg)).toBe(true);
  });

  it("drops other stacks unless a kept stack is named too", () => {
    expect(isQueueable(job({ title: "Java Developer" }), cfg)).toBe(false);
    expect(isQueueable(job({ title: "Java / Angular Developer" }), cfg)).toBe(true);
  });

  it("drops excluded companies", () => {
    expect(isQueueable(job({ company: "Gigs Inc." }), cfg)).toBe(false);
  });

  it("takes employment in the home city in any mode, or remote in the home country", () => {
    const berlin = { country: "Germany", location: "Berlin, Germany" };
    for (const workMode of ["ONSITE", "HYBRID", "REMOTE"] as const) {
      expect(isQueueable(job({ ...berlin, workMode, engagement: "FULL_TIME" }), cfg)).toBe(true);
    }
    expect(isQueueable(job({ ...berlin, workMode: "HYBRID", engagement: "CONTRACT" }), cfg)).toBe(false);
    expect(isQueueable(job({ engagement: "FULL_TIME" }), cfg)).toBe(true);
    expect(isQueueable(job({ workMode: "ONSITE", location: "Munich" }), cfg)).toBe(false);
  });

  it("takes only remote independent work anywhere else", () => {
    for (const country of ["France", null]) {
      const away = { country, location: country };
      expect(isQueueable(job({ ...away, engagement: "CONTRACT" }), cfg)).toBe(true);
      expect(isQueueable(job({ ...away, engagement: "FREELANCE" }), cfg)).toBe(true);
      expect(isQueueable(job({ ...away, engagement: "CONTRACT", workMode: "HYBRID" }), cfg)).toBe(false);
      expect(isQueueable(job({ ...away, engagement: "FULL_TIME" }), cfg)).toBe(false);
      expect(isQueueable(job(away), cfg)).toBe(false);
      expect(isQueueable(job({ ...away, hintsIndependent: true }), cfg)).toBe(true);
      expect(isQueueable(job({ ...away, hintsIndependent: true, engagement: "FULL_TIME" }), cfg)).toBe(false);
    }
    expect(isQueueable(job({ country: "Canada", engagement: "CONTRACT" }), cfg)).toBe(false);
  });

  it("applies no location rule when no home is configured", () => {
    expect(isQueueable(job({ country: "France", workMode: "ONSITE" }), queueConfigSchema.parse({}))).toBe(true);
  });
});

describe("dedupeQueue", () => {
  it("keeps the first of each fingerprint and skips the ones already scored", () => {
    const jobs = ["a", "b", "a", null, null, "c"].map((fingerprint, id) => ({ id, fingerprint }));
    expect(dedupeQueue(jobs, ["c"]).map((j) => j.id)).toEqual([0, 1, 3, 4]);
  });
});

describe("newestFirst", () => {
  it("counts a reactivated job from the day it came back", () => {
    const older = job({ title: "older" });
    const back = job({ title: "back", postedAt: new Date("2025-01-01"), reactivatedAt: new Date("2026-01-15") });
    expect([older, back].sort(newestFirst).map((j) => j.title)).toEqual(["back", "older"]);
  });
});
