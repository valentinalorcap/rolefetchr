import { describe, expect, it, vi } from "vitest";
import { extractLinkedInEmploymentType } from "@/lib/description-fetch";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
const { engagementFromLinkedIn } = await import("@/lib/engagement-check");

const criteria = (label: string, value: string) =>
  `<h3 class="description__job-criteria-subheader">\n ${label}\n </h3>\n <span class="description__job-criteria-text">\n ${value}\n </span>`;

describe("extractLinkedInEmploymentType", () => {
  it("reads the criteria list, not the posting text", () => {
    const html = `<p>Employment type: negotiable</p>${criteria("Seniority level", "Mid")}${criteria("Employment type", "Contract")}`;
    expect(extractLinkedInEmploymentType(html)).toBe("Contract");
    expect(extractLinkedInEmploymentType("<p>Employment type: Contract</p>")).toBeNull();
  });
});

describe("engagementFromLinkedIn", () => {
  it("maps declared types and leaves the rest undeclared", () => {
    expect(engagementFromLinkedIn("Full-time")).toBe("FULL_TIME");
    expect(engagementFromLinkedIn("Temporary")).toBe("CONTRACT");
    expect(engagementFromLinkedIn("Other")).toBeNull();
    expect(engagementFromLinkedIn(null)).toBeNull();
  });
});
