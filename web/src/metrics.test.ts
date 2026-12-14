import { describe, expect, it } from "vitest";
import { computeMetrics, declineCategory, weekStart, type MetricRow } from "./metrics";

const now = Date.parse("2026-12-14T12:00:00Z");
const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
const row = (over: Partial<MetricRow>): MetricRow => ({
  received_at: at(60), responded_at: null, responded_by: null, status: "open", source: "Mercy", payer: "medicare",
  recommendation: null, verification: {}, intake: {}, ...over,
});

const rows: MetricRow[] = [
  row({ status: "accepted", received_at: at(60), responded_at: at(50), responded_by: "u1", verification: { insurance: {} }, intake: { pegTube: "yes" } }),
  row({ status: "accepted", received_at: at(60), responded_at: at(30), responded_by: "u1", source: "St. Ann" }),
  row({ status: "declined", received_at: at(60), responded_at: at(55), responded_by: "u2", payer: "va",
    recommendation: { verdict: "decline", reasons: [{ kind: "decline", text: "VA is not a payer you accept" }, { kind: "ok", text: "x" }] } }),
  row({ status: "open", received_at: at(20), payer: "private_pay" }),
  row({ status: "open", received_at: at(5) }),
];

describe("computeMetrics", () => {
  const m = computeMetrics(rows, { now, revenuePerAdmission: 2500 });

  it("counts referrals, decisions and overdue ones", () => {
    expect([m.received, m.accepted, m.declined, m.open, m.overdue]).toEqual([5, 2, 1, 2, 1]);
  });

  it("works out acceptance rate, response time and the 15-minute share", () => {
    expect(m.acceptRate).toBeCloseTo(2 / 3);
    expect(m.medianMs).toBe(10 * 60_000); // 10, 30 and 5 minutes
    expect(m.withinSla).toBeCloseTo(2 / 3);
  });

  it("estimates revenue won and turned away", () => {
    expect(m.revenueWon).toBe(5000);
    expect(m.revenueTurnedAway).toBe(2500);
    expect(computeMetrics(rows, { now }).revenueWon).toBeNull();
  });

  it("counts insurance verification only where insurance applies", () => {
    expect(m.insuranceVerified).toBeCloseTo(1 / 4); // private pay is left out
  });

  it("groups by source, staff, decline reason and clinical flag", () => {
    expect(m.sources[0]).toMatchObject({ key: "Mercy", received: 4, accepted: 1, declined: 1, open: 2 });
    expect(m.staff.find((s) => s.key === "u1")).toMatchObject({ received: 2, accepted: 2 });
    expect(m.declineReasons).toEqual([{ reason: "Payer not accepted", count: 1 }]);
    expect(m.clinical).toEqual([{ flag: "PEG tube", count: 1 }]);
  });

  it("handles an agency with no referrals", () => {
    const e = computeMetrics([], { now });
    expect([e.received, e.acceptRate, e.medianMs, e.withinSla]).toEqual([0, null, null, null]);
  });
});

describe("helpers", () => {
  it("finds the Monday of a week", () => {
    expect(weekStart("2026-12-17T15:00:00")).toBe("2026-12-14");
    expect(weekStart("2026-12-14T00:30:00")).toBe("2026-12-14");
  });

  it("files decline reasons under business headings", () => {
    expect(declineCategory("Wound care is not in your services")).toBe("Service not offered");
    expect(declineCategory("Dayton is outside your service area")).toBe("Outside service area");
    expect(declineCategory("No openings right now")).toBe("No openings");
  });
});
