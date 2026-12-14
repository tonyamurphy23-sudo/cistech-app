// Reads a pasted referral with Claude and returns the fields for the intake form.
//
// Only signed-in members of the agency with two-step verification can call it
// (the database enforces both). Referral text goes to Claude under Anthropic's
// BAA and is never written to logs here; the audit log records only that an
// extraction happened and who ran it.

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { PAYER_IDS, PAYERS, PROVIDER_TYPES, SERVICE_IDS, SERVICES, labelOf } from "../_shared/catalog.ts";
import { normalizeIntake } from "../_shared/intake.ts";
import { appUrl, callerClient, corsHeaders, isUuid, json, roleInAgency, serviceClient } from "../_shared/http.ts";

const MAX_TEXT = 20_000;

const yesNo = z.enum(["yes", "no", ""]).describe('"yes", "no", or "" if the referral doesn\'t say');
const IntakeFields = z.object({
  dob: z.string().describe("Date of birth YYYY-MM-DD, or empty"),
  patientPhone: z.string(),
  patientAddress: z.string(),
  caregiverName: z.string().describe("Caregiver or family contact: name and relationship"),
  caregiverPhone: z.string(),
  pcpName: z.string().describe("Primary care physician's name, not the referring hospitalist unless they are the PCP"),
  pcpPractice: z.string(),
  pcpPhone: z.string(),
  pcpFax: z.string(),
  pcpEmail: z.string(),
  insurancePlan: z.string().describe("Plan name as written"),
  memberId: z.string(),
  groupNumber: z.string(),
  secondaryInsurance: z.string(),
  copay: z.string(),
  deductible: z.string(),
  authRequired: yesNo,
  nursingHomeStays: z.number().int().nullable().describe("Nursing home or SNF stays in the last 12 months, if stated"),
  highCostMeds: z.string().describe("Expensive medications (biologics, specialty drugs, IV antibiotics, TPN, high-cost pain or chemo drugs), or empty"),
  behaviors: z.string().describe("Behaviors such as wandering, aggression, exit-seeking, substance use, or empty"),
  restraints: yesNo,
  chemo: yesNo,
  chemoDetails: z.string(),
  dialysis: yesNo,
  dialysisDetails: z.string().describe("Type (hemo or peritoneal), schedule and center"),
  ventilator: yesNo,
  pegTube: yesNo,
  isolation: yesNo,
  isolationDetails: z.string().describe("Organism and precaution type, e.g. MRSA, contact"),
  icd10: z.array(z.object({
    code: z.string().describe("ICD-10-CM code with the dot, e.g. I50.22"),
    description: z.string(),
    why: z.string().describe("One short phrase on why it sits in this position"),
  })).describe("Suggested ICD-10-CM codes in billing order, primary first. At most 8."),
  ltcLikely: z.enum(["likely", "unclear", "unlikely", ""]),
  adlHelp: z.string().describe("Activities of daily living needing hands-on help"),
  cognition: z.string().describe("Memory, orientation and decision-making"),
  ltcReasons: z.string().describe("One or two sentences explaining ltcLikely"),
});

const ReferralFields = z.object({
  source: z.string().describe("Referring hospital, practice or agency"),
  sourceContact: z.string().describe("Contact person's name, role and phone as written"),
  patientInitials: z.string().describe('Initials only, like "R.M.". Never a full name'),
  age: z.number().int().nullable(),
  diagnosis: z.string().describe("Short list of the main diagnoses"),
  needs: z.array(z.enum(SERVICE_IDS)),
  payer: z.enum([...PAYER_IDS, ""]),
  location: z.string().describe("County or city where care will happen, as written"),
  startDate: z.string().describe("YYYY-MM-DD, or empty if not stated"),
  notes: z.string().describe("One or two sentences of anything else a reviewer should know, or empty"),
  intake: IntakeFields,
});

// ANTHROPIC_API_KEY comes from an organization with a signed BAA. Created on first use so a
// missing key gives a clear error instead of stopping the function from starting.
let anthropic: Anthropic | null = null;

function buildPrompt(text: string, providerType: string, today: string): string {
  return `You read healthcare referrals (hospital discharge, physician office or case manager referrals) for a ${labelOf(PROVIDER_TYPES, providerType).toLowerCase()} admissions team and pull out the fields they need to decide quickly.

Rules:
- patientInitials: initials only. Never write a patient's full name anywhere in your answer.
- needs: every service the patient will need. Use only these ids: ${SERVICES.map(([id, l]) => `${id} (${l})`).join(", ")}. Skilled nursing visits mean skilled_nursing. Hospice referrals include hospice_comfort.
- payer: one of ${PAYERS.map(([id, l]) => `${id} (${l})`).join(", ")}. Medicare Part A or B is medicare. Empty string if unclear.
- startDate: the requested start of care or discharge date. Today is ${today}; resolve words like "tomorrow" or "Friday".
- intake: fill in what the referral states. Mark yes/no items "yes" or "no" only when the referral says so; otherwise "".
- intake.icd10: suggest ICD-10-CM codes supported by the referral, in the order to bill them. Follow ICD-10-CM guidelines:
  - The first code is the primary diagnosis: the condition chiefly responsible for this ${labelOf(PROVIDER_TYPES, providerType).toLowerCase()} admission. For hospice, the terminal diagnosis. For home health and nursing homes, the condition the skilled care is mainly for; it must be acceptable as a principal diagnosis (no symptom codes when a definitive diagnosis is known; aftercare Z codes like Z47.1 only where guidelines allow; use the underlying condition plus status codes instead).
  - Then comorbidities that affect care, most impactful first, then status codes (e.g. Z99.2 dialysis, Z93.1 gastrostomy, Z99.11 ventilator, Z16.- resistant organisms).
  - Follow "code first" and "use additional code" notes and etiology before manifestation. Use the most specific code the text supports; never invent detail it doesn't give.
- intake.ltcLikely: whether the patient looks likely to meet nursing facility level of care for long-term care Medicaid. "likely" when they need hands-on help with several activities of daily living (bathing, dressing, eating, toileting, transfers, mobility), have significant cognitive impairment needing supervision, or need daily skilled nursing that will not end soon. "unlikely" when they are largely independent or the need is short-term rehab only. Otherwise "unclear". Explain in ltcReasons.
- Use an empty string for anything the referral doesn't say.

Referral:
<referral>
${text}
</referral>`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json(req, { error: "Use POST." }, 405);

  let body: { agencyId?: unknown; text?: unknown };
  try {
    body = await req.json();
  } catch {
    return json(req, { error: "Send JSON with agencyId and text." }, 400);
  }
  const { agencyId, text } = body;
  if (!isUuid(agencyId) || typeof text !== "string" || !text.trim()) {
    return json(req, { error: "Send JSON with agencyId and text." }, 400);
  }
  if (text.length > MAX_TEXT) return json(req, { error: `Referral text is over ${MAX_TEXT} characters.` }, 413);

  const caller = callerClient(req);
  const member = await roleInAgency(caller, agencyId);
  if (!member) return json(req, { error: "Sign in with two-step verification as a member of this agency." }, 403);

  const { data: agency } = await caller.from("agencies").select("provider_type").eq("id", agencyId).single();

  if (!Deno.env.get("ANTHROPIC_API_KEY")) {
    console.error("extract-referral: ANTHROPIC_API_KEY is not set");
    return json(req, { error: "Reading with Claude isn't set up yet. Fill in the form by hand." }, 503);
  }
  anthropic ??= new Anthropic();

  let fields: z.infer<typeof ReferralFields>;
  try {
    const response = await anthropic.beta.messages.parse({
      model: "claude-opus-5-5",
      max_tokens: 8000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: betaZodOutputFormat(ReferralFields) },
      messages: [
        { role: "user", content: buildPrompt(text, agency?.provider_type ?? "home_health", new Date().toISOString().slice(0, 10)) },
      ],
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) {
      return json(req, { error: "Claude couldn't read this referral. Fill in the form by hand." }, 422);
    }
    fields = response.parsed_output;
  } catch (err) {
    // Log the error type only. Never log the referral text or the response.
    if (err instanceof Anthropic.RateLimitError) {
      console.error("extract-referral: rate limited");
      return json(req, { error: "Too many requests right now. Try again in a minute." }, 429);
    }
    if (err instanceof Anthropic.APIError) {
      console.error(`extract-referral: Claude API error ${err.status}`);
      return json(req, { error: "Claude is unavailable right now. Fill in the form by hand." }, 502);
    }
    // SDK errors carry no referral text; for anything else log only the error type.
    const detail = err instanceof Anthropic.AnthropicError ? `${err.name}: ${err.message.slice(0, 200)}` : (err as Error)?.name ?? "unknown";
    console.error(`extract-referral: unexpected error (${detail})`);
    return json(req, { error: "Something went wrong reading the referral." }, 500);
  }

  await serviceClient().from("audit_log").insert({
    actor: member.userId,
    agency_id: agencyId,
    action: "ai_extract",
    table_name: "referrals",
  });

  if (!/^\d{4}-\d{2}-\d{2}$/.test(fields.startDate)) fields.startDate = "";
  // Drop anything malformed (codes that aren't ICD-10-CM shaped, bad dates).
  const intake = normalizeIntake(fields.intake);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(intake.dob)) intake.dob = "";
  return json(req, { fields: { ...fields, intake } });
});
