import { describe, expect, it } from "vitest";
import { compareQueue, dedupeQueue, isQueueable, mentions, queueConfigSchema, type QueueCandidate } from "@/lib/queue";

const cfg = queueConfigSchema.parse({
  excludeTitles: ["staff"],
  excludeStacks: ["java", "c++", ".net"],
  keepStacks: ["angular"],
  homeCountry: "Germany",
  homeCity: "Berlin",
  excludeCountries: ["Canada"],
});

const job = (over: Partial<QueueCandidate> = {}): QueueCandidate => ({
  title: "Software Engineer",
  location: null,
  country: null,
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

  it("keeps remote jobs with no country or in the home country", () => {
    expect(isQueueable(job(), cfg)).toBe(true);
    expect(isQueueable(job({ country: "Germany" }), cfg)).toBe(true);
  });

  it("keeps other countries only for remote independent work", () => {
    expect(isQueueable(job({ country: "France" }), cfg)).toBe(false);
    expect(isQueueable(job({ country: "France", engagement: "CONTRACT" }), cfg)).toBe(true);
    expect(isQueueable(job({ country: "Canada", engagement: "CONTRACT" }), cfg)).toBe(false);
  });

  it("requires the home city for hybrid and on-site jobs", () => {
    expect(isQueueable(job({ workMode: "HYBRID", country: "Germany", location: "Berlin, Germany" }), cfg)).toBe(true);
    expect(isQueueable(job({ workMode: "ONSITE", country: "Germany", location: "Munich" }), cfg)).toBe(false);
  });
});

describe("dedupeQueue", () => {
  it("keeps the first of each fingerprint and skips the ones already scored", () => {
    const jobs = ["a", "b", "a", null, null, "c"].map((fingerprint, id) => ({ id, fingerprint }));
    expect(dedupeQueue(jobs, ["c"]).map((j) => j.id)).toEqual([0, 1, 3, 4]);
  });
});

describe("compareQueue", () => {
  it("puts independent and home-country jobs first, then the newest", () => {
    const plain = job({ title: "plain", postedAt: new Date("2026-01-20") });
    const contract = job({ title: "contract", engagement: "CONTRACT" });
    const back = job({ title: "back", country: "Germany", postedAt: new Date("2025-01-01"), reactivatedAt: new Date("2026-01-15") });
    expect([plain, contract, back].sort(compareQueue(cfg)).map((j) => j.title)).toEqual(["back", "contract", "plain"]);
  });
});
