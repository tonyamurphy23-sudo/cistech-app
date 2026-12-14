// The intake checklist: patient contact, insurance and clinical screening.
// Shared by the extract-referral function and the web app so Claude's answers
// and the form use the same keys.

export type YesNo = "yes" | "no" | "";

export type IcdCode = { code: string; description: string; why: string };
export type LtcLikely = "likely" | "unclear" | "unlikely" | "";
export const LTC_APPLICATION = [
  ["", "Not requested"],
  ["requested", "Requested from facility"],
  ["submitted", "Application submitted"],
  ["approved", "Approved"],
  ["denied", "Denied"],
] as const;
export type LtcApplication = (typeof LTC_APPLICATION)[number][0];

export type Intake = {
  // Patient and contact
  dob: string; // YYYY-MM-DD
  patientPhone: string;
  patientAddress: string;
  caregiverName: string; // name and relationship
  caregiverPhone: string;
  // Primary care physician
  pcpName: string;
  pcpPractice: string;
  pcpPhone: string;
  pcpFax: string;
  pcpEmail: string;
  // Insurance
  insurancePlan: string;
  memberId: string;
  groupNumber: string;
  secondaryInsurance: string;
  copay: string;
  deductible: string;
  authRequired: YesNo;
  // Clinical screening
  nursingHomeStays: number | null; // in the last 12 months
  highCostMeds: string;
  behaviors: string;
  restraints: YesNo;
  chemo: YesNo;
  chemoDetails: string;
  dialysis: YesNo;
  dialysisDetails: string;
  ventilator: YesNo;
  pegTube: YesNo;
  isolation: YesNo;
  isolationDetails: string; // organism and precaution type
  // Coding: suggested ICD-10-CM codes in billing order (primary first)
  icd10: IcdCode[];
  // Long-term care (nursing facility level of care) screen
  ltcLikely: LtcLikely;
  adlHelp: string; // ADLs needing hands-on help
  cognition: string; // dementia, orientation, decision-making
  ltcReasons: string;
  ltcApplication: LtcApplication;
  ltcNotes: string;
};

export const EMPTY_INTAKE: Intake = {
  dob: "", patientPhone: "", patientAddress: "", caregiverName: "", caregiverPhone: "",
  pcpName: "", pcpPractice: "", pcpPhone: "", pcpFax: "", pcpEmail: "",
  insurancePlan: "", memberId: "", groupNumber: "", secondaryInsurance: "", copay: "", deductible: "", authRequired: "",
  nursingHomeStays: null, highCostMeds: "", behaviors: "", restraints: "", chemo: "", chemoDetails: "",
  dialysis: "", dialysisDetails: "", ventilator: "", pegTube: "", isolation: "", isolationDetails: "",
  icd10: [], ltcLikely: "", adlHelp: "", cognition: "", ltcReasons: "", ltcApplication: "", ltcNotes: "",
};

/** ICD-10-CM shape: letter, two characters, optional dot and up to four more. */
export const ICD10_RE = /^[A-TV-Z][0-9][0-9A-Z](\.[0-9A-Z]{1,4})?$/;

/** Sections staff sign off on. */
export const VERIFY_SECTIONS = [
  ["contact", "Patient and contact"],
  ["insurance", "Insurance"],
  ["clinical", "Clinical screening"],
  ["coding", "Diagnosis codes"],
  ["ltc", "Long-term care screen"],
] as const;
export type VerifySection = (typeof VERIFY_SECTIONS)[number][0];
export type Verification = Partial<Record<VerifySection, { by: string; at: string; note: string }>>;

/** Fills in any keys an older or partial record is missing. */
export function normalizeIntake(x: unknown): Intake {
  const out = { ...EMPTY_INTAKE };
  if (!x || typeof x !== "object") return out;
  for (const k of Object.keys(EMPTY_INTAKE) as (keyof Intake)[]) {
    const v = (x as Record<string, unknown>)[k];
    if (k === "nursingHomeStays") out.nursingHomeStays = typeof v === "number" && v >= 0 ? Math.round(v) : null;
    else if (k === "icd10") {
      out.icd10 = (Array.isArray(v) ? v : []).flatMap((c) => {
        const code = String(c?.code ?? "").trim().toUpperCase();
        return ICD10_RE.test(code) ? [{ code, description: String(c?.description ?? "").slice(0, 200), why: String(c?.why ?? "").slice(0, 300) }] : [];
      }).slice(0, 12);
    }
    else if (typeof v === "string") (out as Record<string, unknown>)[k] = v;
  }
  for (const k of ["authRequired", "restraints", "chemo", "dialysis", "ventilator", "pegTube", "isolation"] as const) {
    if (!["yes", "no", ""].includes(out[k])) out[k] = "";
  }
  if (!["likely", "unclear", "unlikely", ""].includes(out.ltcLikely)) out.ltcLikely = "";
  if (!LTC_APPLICATION.some(([k]) => k === out.ltcApplication)) out.ltcApplication = "";
  return out;
}

/** Short labels for the high-acuity items, shown as tags on the queue. */
export function clinicalFlags(i: Intake): string[] {
  const f: string[] = [];
  if (i.ventilator === "yes") f.push("Ventilator");
  if (i.pegTube === "yes") f.push("PEG tube");
  if (i.dialysis === "yes") f.push("Dialysis");
  if (i.chemo === "yes") f.push("Chemo");
  if (i.isolation === "yes") f.push(i.isolationDetails ? `Isolation: ${i.isolationDetails}` : "Isolation");
  if (i.restraints === "yes") f.push("Restraints");
  if (i.behaviors.trim()) f.push("Behaviors");
  if (i.highCostMeds.trim()) f.push("High-cost meds");
  if ((i.nursingHomeStays ?? 0) > 0) f.push(`${i.nursingHomeStays} nursing home stay${i.nursingHomeStays === 1 ? "" : "s"}`);
  return f;
}
