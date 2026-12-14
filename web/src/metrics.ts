// Business metrics for one agency, worked out from its referrals. Pure, so it is tested
// on its own and runs the same for every account.

import { PAYERS, labelOf } from "./catalog";
import { clinicalFlags, normalizeIntake } from "./intake";
import type { Recommendation } from "./match";

export const SLA_MS = 15 * 60 * 1000;

export type MetricRow = {
  received_at: string;
  responded_at: string | null;
  responded_by: string | null;
  status: "open" | "accepted" | "declined";
  source: string | null;
  payer: string | null;
  recommendation: Recommendation | null;
  verification: Record<string, unknown> | null;
  intake: unknown;
};

export type Group = { key: string; received: number; accepted: number; declined: number; open: number; acceptRate: number | null; medianMs: number | null };

export type Metrics = {
  received: number;
  accepted: number;
  declined: number;
  open: number;
  overdue: number;
  acceptRate: number | null; // accepted / decided
  medianMs: number | null;
  withinSla: number | null; // share answered within 15 minutes
  insuranceVerified: number | null; // share of referrals with a payer other than private pay
  revenueWon: number | null;
  revenueTurnedAway: number | null;
  weeks: { start: string; received: number; accepted: number }[];
  sources: Group[];
  payers: Group[];
  staff: Group[];
  declineReasons: { reason: string; count: number }[];
  clinical: { flag: string; count: number }[];
};

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const share = (n: number, d: number) => (d ? n / d : null);
const took = (r: MetricRow) => (r.responded_at ? Date.parse(r.responded_at) - Date.parse(r.received_at) : null);

/** Monday of the week the date falls in, as YYYY-MM-DD (local time). */
export function weekStart(iso: string): string {
  const d = new Date(iso);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Groups a decline reason under a short business heading. */
export function declineCategory(text: string): string {
  if (/not in your services/.test(text)) return "Service not offered";
  if (/not a payer you accept/.test(text)) return "Payer not accepted";
  if (/outside your service area/.test(text)) return "Outside service area";
  if (/No openings/.test(text)) return "No openings";
  if (/ventilator/i.test(text)) return "Service not offered";
  return "Other";
}

function group(rows: MetricRow[], keyOf: (r: MetricRow) => string | null): Group[] {
  const by = new Map<string, MetricRow[]>();
  for (const r of rows) {
    const k = keyOf(r);
    if (!k) continue;
    by.set(k, [...(by.get(k) ?? []), r]);
  }
  return [...by].map(([key, rs]) => {
    const accepted = rs.filter((r) => r.status === "accepted").length;
    const declined = rs.filter((r) => r.status === "declined").length;
    return {
      key, received: rs.length, accepted, declined, open: rs.length - accepted - declined,
      acceptRate: share(accepted, accepted + declined),
      medianMs: median(rs.map(took).filter((t): t is number => t != null)),
    };
  }).sort((a, b) => b.received - a.received || a.key.localeCompare(b.key));
}

export function computeMetrics(rows: MetricRow[], opts: { now?: number; revenuePerAdmission?: number | null } = {}): Metrics {
  const now = opts.now ?? Date.now();
  const accepted = rows.filter((r) => r.status === "accepted");
  const declined = rows.filter((r) => r.status === "declined");
  const open = rows.filter((r) => r.status === "open");
  const times = rows.map(took).filter((t): t is number => t != null);
  const insured = rows.filter((r) => r.payer && r.payer !== "private_pay");
  const rev = opts.revenuePerAdmission && opts.revenuePerAdmission > 0 ? opts.revenuePerAdmission : null;

  const weeks = new Map<string, { received: number; accepted: number }>();
  for (const r of rows) {
    const w = weekStart(r.received_at);
    const e = weeks.get(w) ?? { received: 0, accepted: 0 };
    e.received++;
    if (r.status === "accepted") e.accepted++;
    weeks.set(w, e);
  }

  const reasons = new Map<string, number>();
  for (const r of declined) {
    const cats = new Set((r.recommendation?.reasons ?? []).filter((x) => x.kind === "decline").map((x) => declineCategory(x.text)));
    if (!cats.size) cats.add("Declined by staff");
    for (const c of cats) reasons.set(c, (reasons.get(c) ?? 0) + 1);
  }

  const flags = new Map<string, number>();
  for (const r of rows) {
    for (const f of clinicalFlags(normalizeIntake(r.intake))) {
      const name = f.startsWith("Isolation") ? "Isolation" : /nursing home stay/.test(f) ? "Recent nursing home stay" : f;
      flags.set(name, (flags.get(name) ?? 0) + 1);
    }
  }

  return {
    received: rows.length,
    accepted: accepted.length,
    declined: declined.length,
    open: open.length,
    overdue: open.filter((r) => now - Date.parse(r.received_at) > SLA_MS).length,
    acceptRate: share(accepted.length, accepted.length + declined.length),
    medianMs: median(times),
    withinSla: share(times.filter((t) => t <= SLA_MS).length, times.length),
    insuranceVerified: share(insured.filter((r) => r.verification && "insurance" in r.verification).length, insured.length),
    revenueWon: rev == null ? null : accepted.length * rev,
    revenueTurnedAway: rev == null ? null : declined.length * rev,
    weeks: [...weeks].sort(([a], [b]) => a.localeCompare(b)).map(([start, v]) => ({ start, ...v })),
    sources: group(rows, (r) => r.source?.trim() || "Unknown source"),
    payers: group(rows, (r) => (r.payer ? labelOf(PAYERS, r.payer) : "Unknown payer")),
    staff: group(rows.filter((r) => r.status !== "open"), (r) => r.responded_by),
    declineReasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    clinical: [...flags].map(([flag, count]) => ({ flag, count })).sort((a, b) => b.count - a.count),
  };
}
