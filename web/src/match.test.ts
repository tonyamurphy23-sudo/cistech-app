import { describe, expect, it } from "vitest";
import { recommend, replyText, type Profile } from "./match";
import { EMPTY_INTAKE, clinicalFlags, normalizeIntake } from "./intake";

const profile: Profile = {
  open_slots: 2,
  service_area: ["Franklin County", "Columbus"],
  services: ["skilled_nursing", "wound_care", "pt"],
  payers: ["medicare", "medicaid"],
};

const base = { needs: ["skilled_nursing", "pt"], payer: "medicare", location: "Franklin County", diagnosis: "Hip replacement" };

describe("recommend", () => {
  it("recommends accepting a referral that fits on every count", () => {
    const r = recommend(base, profile);
    expect(r.verdict).toBe("accept");
    expect(r.reasons.every((x) => x.kind === "ok")).toBe(true);
  });

  it("declines a service the agency doesn't provide, and lists that first", () => {
    const r = recommend({ ...base, needs: ["pt", "ventilator"] }, profile);
    expect(r.verdict).toBe("decline");
    expect(r.reasons[0].text).toBe("Ventilator is not in your services");
  });

  it("declines a payer the agency doesn't accept", () => {
    expect(recommend({ ...base, payer: "va" }, profile).verdict).toBe("decline");
  });

  it("matches the service area in either direction, ignoring case", () => {
    expect(recommend({ ...base, location: "columbus, OH" }, profile).verdict).toBe("accept");
    expect(recommend({ ...base, location: "Franklin" }, profile).verdict).toBe("accept");
    expect(recommend({ ...base, location: "Pickaway County" }, profile).verdict).toBe("decline");
  });

  it("declines when there are no openings", () => {
    expect(recommend(base, { ...profile, open_slots: 0 }).verdict).toBe("decline");
  });

  it("asks for review when details are missing", () => {
    expect(recommend({ ...base, payer: null }, profile).verdict).toBe("review");
    expect(recommend({ ...base, diagnosis: "" }, profile).verdict).toBe("review");
    expect(recommend({ ...base, needs: [] }, profile).verdict).toBe("review");
    expect(recommend(base, null).verdict).toBe("review");
  });
});

describe("replyText", () => {
  const ref = { source_contact: "Dana W., RN, 614-555-0142", source: "Riverside", patient_initials: "R.M.", start_date: "2026-10-30" };

  it("writes an acceptance addressed to the contact", () => {
    const text = replyText(ref, "accepted", recommend(base, profile), "Sample Home Health");
    expect(text).toContain("Hi Dana W.,");
    expect(text).toContain("for R.M. Sample Home Health");
    expect(text).toContain("Sample Home Health can accept and start care on Oct 30");
  });

  it("explains a decline in the agency's own voice", () => {
    const rec = recommend({ ...base, needs: ["dialysis"], location: "Licking County" }, profile);
    const text = replyText(ref, "declined", rec, "Sample Home Health");
    expect(text).toContain("we don't provide dialysis; Licking County is outside our service area");
    expect(text).not.toContain("your");
  });
});

describe("intake screening", () => {
  const intake = { ...EMPTY_INTAKE, pcpName: "Dr. Lee" };
  const verified = { insurance: { by: "a@b.c", at: "2026-12-14T00:00:00Z", note: "Called payer" } };

  it("asks for insurance verification until it's done", () => {
    expect(recommend({ ...base, intake }, profile).verdict).toBe("review");
    const r = recommend({ ...base, intake, verification: verified }, profile);
    expect(r.verdict).toBe("accept");
    expect(r.reasons.some((x) => x.text.startsWith("Insurance verified"))).toBe(true);
  });

  it("declines a ventilator patient when the agency doesn't do ventilators", () => {
    const r = recommend({ ...base, intake: { ...intake, ventilator: "yes" }, verification: verified }, profile);
    expect(r.verdict).toBe("decline");
  });

  it("flags isolation, chemo, restraints and repeat nursing home stays for review", () => {
    for (const extra of [{ isolation: "yes" }, { chemo: "yes" }, { restraints: "yes" }, { nursingHomeStays: 3 }] as const) {
      expect(recommend({ ...base, intake: { ...intake, ...extra }, verification: verified }, profile).verdict).toBe("review");
    }
  });

  it("asks for the primary care physician when the referral doesn't name one", () => {
    const r = recommend({ ...base, intake: { ...intake, pcpName: "" }, verification: verified }, profile);
    expect(r.verdict).toBe("review");
    expect(r.reasons[0].text).toMatch(/primary care physician/);
  });

  it("lists clinical flags for the queue", () => {
    expect(clinicalFlags({ ...intake, ventilator: "yes", isolation: "yes", isolationDetails: "MRSA, contact" }))
      .toEqual(["Ventilator", "Isolation: MRSA, contact"]);
  });

  it("fills in missing keys and drops bad values", () => {
    const n = normalizeIntake({ copay: "$20", chemo: "maybe", nursingHomeStays: -1 });
    expect(n.copay).toBe("$20");
    expect(n.chemo).toBe("");
    expect(n.nursingHomeStays).toBeNull();
  });
});
