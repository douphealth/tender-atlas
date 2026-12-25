import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Notice } from "@/lib/procurement/sources";
import { daysLeft } from "./format";
import { StatusPill } from "./TenderList";

const pill = (deadlineAt: string | null, status = "open") => renderToStaticMarkup(<StatusPill n={{ deadlineAt, status, stage: "competition" } as Notice} />);

describe("days left until a deadline", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["2026-12-25T00:00:01Z", "2026-12-25T14:30:00Z", "2026-12-25T23:59:58Z"])("counts calendar days at %s", (now) => {
    vi.setSystemTime(new Date(now));
    expect(["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2027-01-01"].map(daysLeft)).toEqual([-1, 0, 1, 2, 7]);
    expect(daysLeft(null)).toBeNull();
  });

  it("says on a notice what is true on that day", () => {
    vi.setSystemTime(new Date("2026-12-25T14:30:00Z"));
    expect(pill("2026-12-25")).toContain("Closes today");
    expect(pill("2026-12-26")).toContain("1 day left");
    expect(pill("2026-12-27")).toContain("2 days left");
    expect(pill("2026-12-24")).toContain("Deadline passed");
    expect(pill("2026-12-24")).toContain("bg-muted");
    expect(pill("2026-12-24", "awarded")).toContain("Awarded");
  });
});
