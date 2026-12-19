import "./style.css";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { FunctionsHttpError } from "@supabase/supabase-js";
import { PAYERS, PROVIDER_TYPES, SERVICES, labelOf } from "./catalog";
import { EMPTY_INTAKE, LTC_APPLICATION, VERIFY_SECTIONS, type IcdCode, clinicalFlags, normalizeIntake, type Intake, type Verification, type VerifySection } from "./intake";
import { formatDate, recommend, replyText, type Profile, type Recommendation } from "./match";
import { computeMetrics, type Group, type MetricRow } from "./metrics";
import { supabase } from "./supabase";

// ---------------------------------------------------------------------------
// Types and state
// ---------------------------------------------------------------------------

type Role = "owner" | "admin" | "staff";
type Agency = { id: string; name: string; provider_type: string; role: Role };
type Referral = {
  id: string;
  received_at: string;
  source: string | null;
  source_contact: string | null;
  patient_initials: string | null;
  age: number | null;
  diagnosis: string | null;
  needs: string[];
  payer: string | null;
  location: string | null;
  start_date: string | null;
  notes: string | null;
  status: "open" | "accepted" | "declined";
  recommendation: Recommendation | null;
  reply_text: string | null;
  responded_at: string | null;
  intake: Intake;
  verification: Verification;
};
type View = "queue" | "new" | "reports" | "profile" | "team" | "activity";

const SLA_MS = 15 * 60 * 1000;
// Shows a "sample data only" notice until the Supabase and Anthropic BAAs are in place.
const PROTOTYPE = import.meta.env.VITE_PROTOTYPE_MODE !== "false";
const IDLE_MS = 15 * 60 * 1000;

// Supabase reads and clears the URL hash on load, so note invite and reset links first.
const arrivedToSetPassword = /type=(invite|recovery)/.test(location.hash);

const state = {
  agencies: [] as Agency[],
  agency: null as Agency | null,
  profile: null as Profile | null,
  referrals: [] as Referral[],
  view: "queue" as View,
  channel: null as RealtimeChannel | null,
  loggedIds: "",
  needsPassword: arrivedToSetPassword,
  email: "",
  ready: false, // false while an agency's profile and referrals are loading
  openIntake: "" as string, // referral whose intake checklist is expanded on the queue
  draftVerification: {} as Verification, // sign-offs on the new-referral form
};

const root = document.getElementById("root")!;
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const isManager = () => state.agency?.role === "owner" || state.agency?.role === "admin";

const LOGO = `<svg class="mark" viewBox="0 0 120 120" role="img" aria-label="CIS Tech logo"><defs><linearGradient id="lb" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1E6FD9"/><stop offset="1" stop-color="#0A2E6E"/></linearGradient><linearGradient id="ls" gradientUnits="userSpaceOnUse" x1="53" y1="0" x2="67" y2="0"><stop offset="0" stop-color="#fff"/><stop offset=".5" stop-color="#D5DCE4"/><stop offset="1" stop-color="#9AA6B4"/></linearGradient></defs><rect x="4" y="4" width="112" height="112" rx="30" fill="url(#lb)"/><rect x="56" y="30" width="8" height="72" rx="4" fill="url(#ls)"/><circle cx="60" cy="22" r="7" fill="url(#ls)"/><circle cx="60" cy="22" r="2.8" fill="#0A2E6E"/><path d="M76 36 C52 30 42 45 60 51 C78 57 78 68 60 72 C42 76 42 88 60 92 C67 94 70 98 66 102" fill="none" stroke="#0E3A82" stroke-width="12" stroke-linecap="round"/><path d="M76 36 C52 30 42 45 60 51 C78 57 78 68 60 72 C42 76 42 88 60 92 C67 94 70 98 66 102" fill="none" stroke="url(#ls)" stroke-width="6.5" stroke-linecap="round"/><circle cx="77" cy="36.5" r="5" fill="url(#ls)"/><rect x="54" y="67.5" width="12" height="9" fill="#0E3A82"/><rect x="56" y="62" width="8" height="20" fill="url(#ls)"/></svg>`;

// ---------------------------------------------------------------------------
// Routing: sign in -> set password -> two-step verification -> agency -> app
// ---------------------------------------------------------------------------

let routing: Promise<void> | null = null;
function route(): Promise<void> {
  routing ??= doRoute().finally(() => (routing = null));
  return routing;
}

async function doRoute() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return renderSignIn();
  state.email = session.user.email ?? "";
  if (state.needsPassword) return renderSetPassword();

  // Two-step verification is a database switch (public.app_settings): off while
  // CIS Tech is a prototype, required before real patient data. If the check
  // fails, ask for it anyway.
  const { data: mfaRequired, error: mfaError } = await supabase.rpc("mfa_required");
  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if ((mfaRequired !== false || mfaError) && aal?.currentLevel !== "aal2") {
    const { data: factors } = await supabase.auth.mfa.listFactors();
    const verified = factors?.totp.find((f) => f.status === "verified");
    return verified ? renderMfaChallenge(verified.id) : renderMfaEnroll();
  }

  const { data: rows, error } = await supabase
    .from("memberships")
    .select("role, agencies(id, name, provider_type)")
    .eq("user_id", session.user.id);
  if (error) return renderMessage("Couldn't load your account", error.message);
  state.agencies = (rows ?? []).flatMap((r) => {
    const a = r.agencies as unknown as { id: string; name: string; provider_type: string } | null;
    return a ? [{ ...a, role: r.role as Role }] : [];
  });
  if (!state.agencies.length) return renderCreateAgency();
  await openAgency(state.agencies[0]);
}

function authShell(title: string, body: string) {
  root.innerHTML = `<div class="auth"><div class="auth-card panel">
    <div class="brand">${LOGO}<div><b>CIS<span> TECH</span></b><small>Referral Desk</small></div></div>
    <h1>${esc(title)}</h1>${body}</div></div>`;
}

function renderMessage(title: string, text: string) {
  authShell(title, `<p class="muted">${esc(text)}</p><button class="btn" id="out">Sign out</button>`);
  $("#out").onclick = () => supabase.auth.signOut();
}

function renderSignIn(note = "") {
  authShell("Sign in", `
    ${note ? `<p class="status">${esc(note)}</p>` : ""}
    <form id="f" class="stack">
      <label class="field">Email<input id="email" type="email" autocomplete="username" required></label>
      <label class="field">Password<input id="password" type="password" autocomplete="current-password" required></label>
      <button class="btn primary">Sign in</button>
      <p class="status" id="st" aria-live="polite"></p>
    </form>
    <button class="link" id="forgot">Forgot your password?</button>`);
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await supabase.auth.signInWithPassword({
      email: $<HTMLInputElement>("#email").value.trim(),
      password: $<HTMLInputElement>("#password").value,
    });
    if (error) setStatus("#st", "That email and password don't match. Try again or reset your password.", true);
  };
  $("#forgot").onclick = async () => {
    const email = $<HTMLInputElement>("#email").value.trim();
    if (!email) return setStatus("#st", "Enter your email first, then select Forgot your password.", true);
    await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${location.origin}/app/` });
    setStatus("#st", "If that email has an account, a reset link is on its way.");
  };
}

function renderSetPassword() {
  authShell("Choose a password", `
    <form id="f" class="stack">
      <p class="muted">At least 12 characters.</p>
      <label class="field">New password<input id="pw" type="password" autocomplete="new-password" minlength="12" required></label>
      <button class="btn primary">Save password</button>
      <p class="status" id="st" aria-live="polite"></p>
    </form>`);
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await supabase.auth.updateUser({ password: $<HTMLInputElement>("#pw").value });
    if (error) return setStatus("#st", error.message, true);
    state.needsPassword = false;
    route();
  };
}

// The QR code's secret is only returned once, when the factor is created. Keep it
// for the whole visit so the QR code never changes while someone is scanning it
// (switching to the phone or back to this tab makes supabase-js re-run routing).
let pendingEnroll: { id: string; qr: string; secret: string } | null = null;

async function renderMfaEnroll() {
  const { data: existing } = await supabase.auth.mfa.listFactors();
  const unverified = (existing?.all ?? []).filter((f) => f.status === "unverified");
  if (pendingEnroll && unverified.some((f) => f.id === pendingEnroll!.id)) return showEnroll(pendingEnroll);
  // A half-finished setup from an earlier visit: its secret is gone, so start fresh.
  for (const f of unverified) await supabase.auth.mfa.unenroll({ factorId: f.id });

  // issuer is the account name the authenticator app shows ("CIS Tech").
  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: "totp", issuer: "CIS Tech", friendlyName: "Microsoft Authenticator",
  });
  if (error || !data) return renderMessage("Couldn't start two-step verification", error?.message ?? "Try again.");
  pendingEnroll = { id: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
  showEnroll(pendingEnroll);
}

function showEnroll(data: { id: string; qr: string; secret: string }) {
  const key = data.secret.replace(/(.{4})/g, "$1 ").trim();
  authShell("Set up two-step verification", `
    <p class="muted">CIS Tech holds patient information, so every account signs in with a code from Microsoft Authenticator. You set this up once.</p>
    <ol class="steps-list">
      <li>Install <b>Microsoft Authenticator</b> on your phone (free from the App Store or Google Play).</li>
      <li>In the app, tap <b>+</b>, then <b>Other account (Google, Facebook, etc.)</b>.</li>
      <li>Scan this QR code <b>from inside Microsoft Authenticator</b>, not with your phone's camera. (The camera shows a long line of text that starts with "otpauth" instead of a code.) The app adds an account called <b>CIS Tech</b>.</li>
      <li>Enter the 6-digit code the app shows for CIS Tech.</li>
    </ol>
    <img class="qr" src="${esc(data.qr)}" alt="QR code to scan with Microsoft Authenticator">
    <p class="muted small">Can't scan? In the app choose <b>Enter code manually</b>, use <b>CIS Tech</b> as the account name and this key: <code>${esc(key)}</code></p>
    ${codeForm()}`);
  bindCodeForm(data.id);
}

function renderMfaChallenge(factorId: string) {
  authShell("Enter your code", `<p class="muted">Open Microsoft Authenticator and enter the 6-digit code shown under CIS Tech.</p>${codeForm()}
    <button class="link" id="out">Sign out</button>`);
  bindCodeForm(factorId);
  $("#out").onclick = () => supabase.auth.signOut();
}

function codeForm() {
  return `<form id="code-f" class="stack">
    <label class="field">6-digit code<input id="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>
    <button class="btn primary">Verify</button>
    <p class="status" id="st" aria-live="polite"></p></form>`;
}

function bindCodeForm(factorId: string) {
  $("#code-f").onsubmit = async (e) => {
    e.preventDefault();
    const code = $<HTMLInputElement>("#code").value.trim();
    const btn = $<HTMLButtonElement>("#code-f button");
    btn.disabled = true;
    setStatus("#st", "Checking…");
    let error: (Error & { code?: string; status?: number }) | null = null;
    // The check is two quick requests (challenge, then verify) that Supabase expects
    // from the same network address. Some networks switch addresses between them,
    // so try the pair a few times before giving up.
    for (let attempt = 0; attempt < 4; attempt++) {
      ({ error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code }));
      if (!error || error.code !== "mfa_ip_address_mismatch") break;
    }
    btn.disabled = false;
    if (error) {
      if (error.code === "mfa_ip_address_mismatch") {
        return setStatus("#st", "Your code may be right, but your internet connection keeps changing address, so it can't be checked. Turn off any VPN or private relay, or try another browser or network, then enter the current code.", true);
      }
      if (error.code === "session_not_found" || error.code === "session_expired" || error.status === 401 || error.status === 403) {
        await supabase.auth.signOut({ scope: "local" });
        return renderSignIn("Your sign-in ended before the code was checked. Sign in again, then enter the current code from Microsoft Authenticator.");
      }
      return setStatus("#st", "That code didn't work. Codes change every 30 seconds; enter the one showing now under CIS Tech. If it still fails, check your phone's date and time are set automatically.", true);
    }
    pendingEnroll = null;
    route();
  };
}

function renderCreateAgency() {
  authShell("Set up your agency", `
    <form id="f" class="stack">
      <label class="field">Business name<input id="name" required maxlength="200"></label>
      <label class="field">Provider type<select id="type">${PROVIDER_TYPES.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></label>
      <button class="btn primary">Create agency</button>
      <p class="status" id="st" aria-live="polite"></p>
    </form>`);
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await supabase.rpc("create_agency", {
      p_name: $<HTMLInputElement>("#name").value.trim(),
      p_type: $<HTMLSelectElement>("#type").value,
    });
    if (error) return setStatus("#st", error.message, true);
    route();
  };
}

// ---------------------------------------------------------------------------
// The app
// ---------------------------------------------------------------------------

async function openAgency(agency: Agency) {
  state.agency = agency;
  state.ready = false;
  renderShell();
  setView(state.view);
  await Promise.all([loadProfile(), loadReferrals()]);
  state.ready = true;
  state.channel?.unsubscribe();
  state.channel = supabase
    .channel(`referrals-${agency.id}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "referrals", filter: `agency_id=eq.${agency.id}` }, () => loadReferrals())
    .subscribe();
  setView(state.view);
}

async function loadProfile() {
  const { data } = await supabase.from("facility_profiles").select("*").eq("agency_id", state.agency!.id).maybeSingle();
  state.profile = data as Profile | null;
}

async function loadReferrals() {
  const { data, error } = await supabase
    .from("referrals")
    .select("id, received_at, source, source_contact, patient_initials, age, diagnosis, needs, payer, location, start_date, notes, status, recommendation, reply_text, responded_at, intake, verification")
    .eq("agency_id", state.agency!.id)
    .order("received_at", { ascending: false })
    .limit(300);
  if (error) return banner(`Couldn't load referrals: ${error.message}`);
  state.referrals = (data ?? []).map((r) => ({ ...r, intake: normalizeIntake(r.intake), verification: (r.verification ?? {}) as Verification })) as Referral[];
  // Don't redraw the queue under someone who is part-way through editing a checklist.
  if (state.ready && state.view === "queue" && !root.querySelector("form.intake-edit.dirty")) renderQueue();
  updateOpenCount();
}

function renderShell() {
  const a = state.agency!;
  root.innerHTML = `
    <header class="top"><div class="wrap top-row">
      <div class="brand">${LOGO}<div><b>CIS<span> TECH</span></b><small>${esc(a.name)}</small></div></div>
      <nav class="tabs" role="tablist">
        <button class="tab" data-view="queue">Queue<span class="count" id="open-count" hidden>0</span></button>
        <button class="tab" data-view="new">New referral</button>
        <button class="tab" data-view="reports">Reports</button>
        <button class="tab" data-view="profile">Facility profile</button>
        <button class="tab" data-view="team">Team</button>
        ${isManager() ? `<button class="tab" data-view="activity">Activity log</button>` : ""}
      </nav>
      <button class="btn small" id="signout">Sign out</button>
    </div></header>
    ${PROTOTYPE ? `<div class="notice"><div class="wrap">Prototype. Use made-up sample referrals only: no real patient information until CIS Tech's BAAs are signed.</div></div>` : ""}
    <div class="banner" id="banner" hidden><div class="wrap" id="banner-text"></div></div>
    <main class="wrap" id="main"></main>`;
  root.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((b) => (b.onclick = () => setView(b.dataset.view as View)));
  $("#signout").onclick = () => supabase.auth.signOut();
}

function setView(v: View) {
  state.view = v;
  root.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === v)));
  // Until the agency's data is in, show a placeholder rather than a form that would be redrawn under the user.
  if (!state.ready) { $("#main").innerHTML = `<div class="panel"><p class="muted">Loading…</p></div>`; return; }
  ({ queue: renderQueue, new: renderIntake, reports: renderReports, profile: renderProfile, team: renderTeam, activity: renderActivity })[v]();
}

function banner(text: string) {
  $("#banner-text").textContent = text;
  $("#banner").hidden = false;
}

function setStatus(sel: string, text: string, isError = false) {
  const el = $(sel);
  el.textContent = text;
  el.classList.toggle("err", isError);
}

// ----- Queue -----

function updateOpenCount() {
  const el = root.querySelector<HTMLElement>("#open-count");
  if (!el) return;
  const n = state.referrals.filter((r) => r.status === "open").length;
  el.textContent = String(n);
  el.hidden = !n;
}

function renderQueue() {
  const open = state.referrals.filter((r) => r.status === "open").sort((a, b) => a.received_at.localeCompare(b.received_at));
  const done = state.referrals.filter((r) => r.status !== "open");
  const times = done.filter((r) => r.responded_at).map((r) => Date.parse(r.responded_at!) - Date.parse(r.received_at)).sort((a, b) => a - b);
  const pct = times.length ? `${Math.round((100 * times.filter((t) => t <= SLA_MS).length) / times.length)}%` : "–";
  const median = times.length ? mmss(times[Math.floor((times.length - 1) / 2)]) : "–";

  $("#main").innerHTML = `
    <div class="stats">
      <div class="stat"><span>Waiting for an answer</span><b>${open.length}</b></div>
      <div class="stat"><span>Answered in 15 min</span><b>${pct}</b></div>
      <div class="stat"><span>Median response</span><b>${median}</b></div>
      <div class="stat"><span>Accepted</span><b>${done.filter((r) => r.status === "accepted").length}</b></div>
    </div>
    <div class="section-head"><h2>Referral queue</h2><button class="btn primary" id="go-new">+ New referral</button></div>
    <div class="list">${state.referrals.length
      ? [...open, ...done].map(cardHTML).join("")
      : `<div class="panel empty"><h3>No referrals yet</h3><p>Add a referral and it shows up here with a 15-minute clock and a recommendation.</p></div>`}</div>`;
  $("#go-new").onclick = () => setView("new");
  root.querySelectorAll<HTMLButtonElement>("[data-decide]").forEach((b) => (b.onclick = () => decide(b.dataset.id!, b.dataset.decide as "accepted" | "declined", b)));
  root.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((b) => (b.onclick = () => copyReply(b)));
  root.querySelectorAll<HTMLDetailsElement>("details[data-intake]").forEach(bindIntakeEditor);
  tick();
  logViews();
}

function cardHTML(r: Referral) {
  const rec = r.status === "open" ? recommend(r, state.profile) : (r.recommendation ?? recommend(r, state.profile));
  const flags = clinicalFlags(r.intake);
  const nVerified = VERIFY_SECTIONS.filter(([k]) => r.verification[k]).length;
  const chip = { accept: ["accept", "Recommend accept"], review: ["review", "Needs review"], decline: ["decline", "Recommend decline"] }[rec.verdict];
  const right = r.status === "open"
    ? `<span class="chip ${chip[0]}">${chip[1]}</span>`
    : `<span class="chip ${r.status === "accepted" ? "accept" : "decline"}">${r.status === "accepted" ? "Accepted" : "Declined"}</span>`;
  const actions = r.status === "open"
    ? `<div class="actions"><button class="btn good small" data-decide="accepted" data-id="${esc(r.id)}">Accept</button>
       <button class="btn bad small" data-decide="declined" data-id="${esc(r.id)}">Decline</button></div>`
    : `<div class="reply"><div class="reply-head"><b>Reply to referral source</b><button class="btn small" data-copy="${esc(r.id)}">Copy</button></div>
       <p id="reply-${esc(r.id)}">${esc(r.reply_text)}</p></div>`;
  return `<article class="ref" data-ref="${esc(r.id)}">
    <div class="clockcol" data-clock="${esc(r.id)}"></div>
    <div class="body">
      <div class="ref-top"><div><h3>${esc(r.patient_initials || "Patient")}${r.age != null ? `, ${esc(r.age)}` : ""} · ${esc(r.diagnosis || "Diagnosis not given")}</h3>
        <p class="muted small">Received ${esc(new Date(r.received_at).toLocaleString())}</p></div>${right}</div>
      <div class="facts">
        <span>Source <b>${esc(r.source || "Unknown")}</b></span>
        ${r.source_contact ? `<span>Contact <b>${esc(r.source_contact)}</b></span>` : ""}
        <span>Payer <b>${esc(r.payer ? labelOf(PAYERS, r.payer) : "Unknown")}</b></span>
        <span>Location <b>${esc(r.location || "Unknown")}</b></span>
        ${r.start_date ? `<span>Start <b>${esc(formatDate(r.start_date))}</b></span>` : ""}
        ${r.intake.copay ? `<span>Copay <b>${esc(r.intake.copay)}</b></span>` : ""}
        ${r.payer && r.payer !== "private_pay" ? `<span>Insurance <b>${r.verification.insurance ? "Verified" : "Not verified"}</b></span>` : ""}
      </div>
      ${flags.length ? `<div class="flags">${flags.map((f) => `<span class="chip review">${esc(f)}</span>`).join("")}</div>` : ""}
      <div class="facts"><span>Needs <b>${esc(r.needs.map((n) => labelOf(SERVICES, n)).join(", ") || "None listed")}</b></span></div>
      ${r.notes ? `<p class="muted small">${esc(r.notes)}</p>` : ""}
      <ul class="reasons">${rec.reasons.map((x) => `<li class="${x.kind}">${esc(x.text)}</li>`).join("")}</ul>
      <details class="intake-box" data-intake="${esc(r.id)}" ${state.openIntake === r.id ? "open" : ""}>
        <summary>Intake checklist <span class="muted small">${nVerified} of ${VERIFY_SECTIONS.length} sections verified</span></summary>
        <form class="intake-edit" autocomplete="off">${intakeHTML(r.intake, r.verification)}
          <div class="actions"><button class="btn primary small">Save checklist</button><span class="status" aria-live="polite"></span></div>
        </form>
      </details>
      ${actions}
    </div></article>`;
}

function tick() {
  const now = Date.now();
  root.querySelectorAll<HTMLElement>("[data-clock]").forEach((el) => {
    const r = state.referrals.find((x) => x.id === el.dataset.clock);
    if (!r) return;
    const received = Date.parse(r.received_at);
    let t: string, sub: string, cls: string, pct: number;
    if (r.status === "open") {
      const elapsed = now - received, left = SLA_MS - elapsed;
      cls = left <= 0 ? "bad" : elapsed > 10 * 60 * 1000 ? "warn" : "ok";
      t = left > 0 ? mmss(left) : `+${mmss(-left)}`;
      sub = left > 0 ? "left to answer" : "overdue";
      pct = Math.min(100, (elapsed / SLA_MS) * 100);
      el.closest(".ref")!.classList.toggle("overdue", left <= 0);
    } else {
      const took = Date.parse(r.responded_at ?? r.received_at) - received;
      cls = took <= SLA_MS ? "ok" : "bad";
      t = mmss(took);
      sub = took <= SLA_MS ? "answered in time" : "answered late";
      pct = Math.min(100, (took / SLA_MS) * 100);
    }
    el.innerHTML = `<span class="t ${cls}">${t}</span><small>${sub}</small><div class="meter"><i class="${cls}" style="width:${pct}%"></i></div>`;
  });
}

function mmss(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

async function decide(id: string, status: "accepted" | "declined", btn: HTMLButtonElement) {
  const r = state.referrals.find((x) => x.id === id);
  if (!r || r.status !== "open") return;
  btn.disabled = true;
  // Save any unsaved checklist edits on this card along with the decision.
  const form = root.querySelector<HTMLFormElement>(`.ref[data-ref="${id}"] form.intake-edit.dirty`);
  const intake = form ? readIntake(form) : r.intake;
  const rec = recommend({ ...r, intake }, state.profile);
  const { error } = await supabase
    .from("referrals")
    .update({ status, recommendation: rec, reply_text: replyText(r, status, rec, state.agency!.name), ...(form ? { intake } : {}) })
    .eq("id", id);
  if (error) {
    btn.disabled = false;
    return banner(`Couldn't save that decision: ${error.message}`);
  }
  form?.classList.remove("dirty");
  await loadReferrals();
}

function copyReply(btn: HTMLButtonElement) {
  const el = $(`#reply-${btn.dataset.copy}`);
  navigator.clipboard.writeText(el.textContent ?? "").then(
    () => { btn.textContent = "Copied"; setTimeout(() => (btn.textContent = "Copy"), 1500); },
    () => { const range = document.createRange(); range.selectNodeContents(el); getSelection()?.removeAllRanges(); getSelection()?.addRange(range); },
  );
}

// Record which referrals were shown on screen (HIPAA access logging).
function logViews() {
  const ids = state.referrals.map((r) => r.id);
  const key = ids.join(",");
  if (!ids.length || key === state.loggedIds) return;
  state.loggedIds = key;
  // Supabase queries run only when awaited or then'd.
  supabase.rpc("log_access", { p_agency: state.agency!.id, p_record_ids: ids, p_context: "queue" }).then(({ error }) => {
    if (error) state.loggedIds = ""; // try again on the next render
  });
}

// ----- New referral -----

function renderIntake() {
  $("#main").innerHTML = `
    <div class="intake">
      <div class="panel">
        <div><h2>Paste the referral</h2><p class="muted">Paste a fax, email or portal message. Claude pulls out the details and fills in the form.</p></div>
        <textarea id="raw" rows="14" maxlength="20000" placeholder="Paste referral text here"></textarea>
        <div class="actions"><button class="btn primary" id="extract">Read with Claude</button></div>
        <p class="status" id="ex-st" aria-live="polite"></p>
      </div>
      <form class="panel" id="ref-form" autocomplete="off">
        <h2>Referral details</h2>
        <div class="grid2">
          <label class="field">Referral source<input id="f-source" maxlength="300"></label>
          <label class="field">Contact<input id="f-contact" maxlength="300"></label>
        </div>
        <div class="grid3">
          <label class="field">Patient initials<input id="f-initials" maxlength="10" placeholder="R.M."></label>
          <label class="field">Age<input id="f-age" type="number" min="0" max="130"></label>
          <label class="field">Start of care<input id="f-start" type="date"></label>
        </div>
        <label class="field">Diagnosis<input id="f-dx" maxlength="1000"></label>
        <div class="grid2">
          <label class="field">Payer<select id="f-payer"><option value="">Unknown</option>${PAYERS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></label>
          <label class="field">Patient location<input id="f-location" maxlength="200" placeholder="County or city"></label>
        </div>
        <fieldset class="field"><legend>Care needs</legend><div class="checks">${SERVICES.map(([v, l]) => `<label><input type="checkbox" value="${v}" name="need">${l}</label>`).join("")}</div></fieldset>
        <label class="field">Notes<textarea id="f-notes" rows="2" maxlength="2000"></textarea></label>
        <div id="f-intake">${intakeHTML(EMPTY_INTAKE, {})}</div>
        <div class="preview" id="preview"></div>
        <div class="actions"><button class="btn primary" id="add">Add to queue</button><span class="status" id="add-st" aria-live="polite"></span></div>
      </form>
    </div>`;
  state.draftVerification = {};
  bindVerifyButtons($("#f-intake"), state.draftVerification, () => renderPreview());
  bindIcdList($("#f-intake"), () => renderPreview());
  bindLtcRequest($("#f-intake"), () => readForm(), () => renderPreview());
  bindPcpLetter($("#f-intake"), () => readForm(), () => {});
  $("#extract").onclick = extract;
  $("#ref-form").oninput = renderPreview;
  $("#ref-form").onsubmit = addReferral;
  renderPreview();
}

function readForm() {
  const v = (id: string) => $<HTMLInputElement>(id).value.trim();
  return {
    source: v("#f-source") || null,
    source_contact: v("#f-contact") || null,
    patient_initials: v("#f-initials") || null,
    age: v("#f-age") ? Number(v("#f-age")) : null,
    start_date: v("#f-start") || null,
    diagnosis: v("#f-dx") || null,
    payer: v("#f-payer") || null,
    location: v("#f-location") || null,
    notes: v("#f-notes") || null,
    needs: [...root.querySelectorAll<HTMLInputElement>('input[name="need"]:checked')].map((i) => i.value),
    intake: readIntake($("#f-intake")),
    verification: state.draftVerification,
  };
}

function renderPreview() {
  const rec = recommend(readForm(), state.profile);
  const chip = { accept: ["accept", "Recommend accept"], review: ["review", "Needs review"], decline: ["decline", "Recommend decline"] }[rec.verdict];
  $("#preview").innerHTML = `<div class="actions"><h3>Recommendation</h3><span class="chip ${chip[0]}">${chip[1]}</span></div>
    <ul class="reasons">${rec.reasons.map((x) => `<li class="${x.kind}">${esc(x.text)}</li>`).join("")}</ul>`;
}

async function extract() {
  const text = $<HTMLTextAreaElement>("#raw").value.trim();
  if (!text) return setStatus("#ex-st", "Paste a referral first.", true);
  const btn = $<HTMLButtonElement>("#extract");
  btn.disabled = true;
  setStatus("#ex-st", "Claude is reading the referral...");
  const { data, error } = await supabase.functions.invoke("extract-referral", { body: { agencyId: state.agency!.id, text } });
  btn.disabled = false;
  if (error) {
    const msg = error instanceof FunctionsHttpError ? (await error.context.json().catch(() => ({}))).error : null;
    return setStatus("#ex-st", msg ?? "Claude couldn't read this referral. Fill in the form by hand.", true);
  }
  const f = data.fields;
  $<HTMLInputElement>("#f-source").value = f.source;
  $<HTMLInputElement>("#f-contact").value = f.sourceContact;
  $<HTMLInputElement>("#f-initials").value = f.patientInitials;
  $<HTMLInputElement>("#f-age").value = f.age ?? "";
  $<HTMLInputElement>("#f-start").value = f.startDate;
  $<HTMLInputElement>("#f-dx").value = f.diagnosis;
  $<HTMLSelectElement>("#f-payer").value = f.payer;
  $<HTMLInputElement>("#f-location").value = f.location;
  $<HTMLTextAreaElement>("#f-notes").value = f.notes;
  root.querySelectorAll<HTMLInputElement>('input[name="need"]').forEach((i) => (i.checked = f.needs.includes(i.value)));
  if (f.intake) writeIntake($("#f-intake"), normalizeIntake(f.intake));
  renderPreview();
  setStatus("#ex-st", "Done. Check the details, then add it to the queue.");
}

async function addReferral(e: Event) {
  e.preventDefault();
  const r = readForm();
  if (!r.patient_initials && !r.diagnosis) return setStatus("#add-st", "Add at least patient initials or a diagnosis.", true);
  const { error } = await supabase.from("referrals").insert({
    ...r,
    agency_id: state.agency!.id,
    raw_text: $<HTMLTextAreaElement>("#raw").value.slice(0, 20000) || null,
  });
  if (error) return setStatus("#add-st", `Couldn't add the referral: ${error.message}`, true);
  await loadReferrals();
  setView("queue");
}

// ----- Intake checklist (new-referral form and queue cards) -----

const YES_NO = (k: keyof Intake, v: string) =>
  `<select data-k="${k}">${[["", "Unknown"], ["yes", "Yes"], ["no", "No"]].map(([o, l]) => `<option value="${o}" ${o === v ? "selected" : ""}>${l}</option>`).join("")}</select>`;
const TEXT = (k: keyof Intake, v: string, extra = "") => `<input data-k="${k}" value="${esc(v)}" maxlength="500" ${extra}>`;

function intakeHTML(i: Intake, v: Verification) {
  const sec = (k: VerifySection, title: string, body: string) =>
    `<fieldset class="intake-sec" data-sec="${k}"><legend>${title}</legend>${body}<div class="verify" data-verify="${k}">${verifyBarHTML(k, v)}</div></fieldset>`;
  return sec("contact", "Patient and contact", `
      <div class="grid3">
        <label class="field">Date of birth<input type="date" data-k="dob" value="${esc(i.dob)}"></label>
        <label class="field">Patient phone${TEXT("patientPhone", i.patientPhone, 'type="tel"')}</label>
        <label class="field">Address${TEXT("patientAddress", i.patientAddress)}</label>
      </div>
      <div class="grid2">
        <label class="field">Caregiver or contact (name, relationship)${TEXT("caregiverName", i.caregiverName)}</label>
        <label class="field">Caregiver phone${TEXT("caregiverPhone", i.caregiverPhone, 'type="tel"')}</label>
      </div>
      <div class="grid3">
        <label class="field">Primary care physician${TEXT("pcpName", i.pcpName, 'placeholder="Dr. name"')}</label>
        <label class="field">Practice${TEXT("pcpPractice", i.pcpPractice)}</label>
        <label class="field">PCP email${TEXT("pcpEmail", i.pcpEmail, 'type="email"')}</label>
      </div>
      <div class="grid3">
        <label class="field">PCP phone${TEXT("pcpPhone", i.pcpPhone, 'type="tel"')}</label>
        <label class="field">PCP fax${TEXT("pcpFax", i.pcpFax, 'type="tel"')}</label>
        <div class="field end"><button type="button" class="btn small" data-pcp-letter>Write to the PCP</button></div>
      </div>
      <div class="pcp-msg" hidden></div>`)
    + sec("insurance", "Insurance", `
      <div class="grid3">
        <label class="field">Plan name${TEXT("insurancePlan", i.insurancePlan, 'placeholder="e.g. Humana Gold Plus HMO"')}</label>
        <label class="field">Member ID${TEXT("memberId", i.memberId)}</label>
        <label class="field">Group number${TEXT("groupNumber", i.groupNumber)}</label>
      </div>
      <div class="grid3">
        <label class="field">Secondary insurance${TEXT("secondaryInsurance", i.secondaryInsurance)}</label>
        <label class="field">Copay${TEXT("copay", i.copay, 'placeholder="e.g. $20 per visit"')}</label>
        <label class="field">Deductible left${TEXT("deductible", i.deductible)}</label>
      </div>
      <div class="grid3"><label class="field">Prior authorization required${YES_NO("authRequired", i.authRequired)}</label></div>`)
    + sec("clinical", "Clinical screening", `
      <div class="grid3">
        <label class="field">Nursing home stays, last 12 months<input type="number" min="0" max="99" data-k="nursingHomeStays" value="${i.nursingHomeStays ?? ""}"></label>
        <label class="field">High-cost medications${TEXT("highCostMeds", i.highCostMeds, 'placeholder="None, or list them"')}</label>
        <label class="field">Behaviors${TEXT("behaviors", i.behaviors, 'placeholder="e.g. wandering, aggression"')}</label>
      </div>
      <div class="grid4">
        <label class="field">Ventilator${YES_NO("ventilator", i.ventilator)}</label>
        <label class="field">PEG tube${YES_NO("pegTube", i.pegTube)}</label>
        <label class="field">Restraints (current or past)${YES_NO("restraints", i.restraints)}</label>
        <label class="field">Dialysis${YES_NO("dialysis", i.dialysis)}</label>
      </div>
      <div class="grid3">
        <label class="field">Dialysis details${TEXT("dialysisDetails", i.dialysisDetails, 'placeholder="Type, schedule, center"')}</label>
        <label class="field">Chemotherapy${YES_NO("chemo", i.chemo)}</label>
        <label class="field">Chemo medications${TEXT("chemoDetails", i.chemoDetails)}</label>
      </div>
      <div class="grid3">
        <label class="field">Isolation precautions${YES_NO("isolation", i.isolation)}</label>
        <label class="field">Organism and precaution type${TEXT("isolationDetails", i.isolationDetails, 'placeholder="e.g. MRSA, contact"')}</label>
      </div>`)
    + sec("coding", "Diagnosis codes (ICD-10-CM), in billing order", `
      <p class="muted small">The first code is the primary diagnosis, the main reason for this admission; the rest follow by how much they affect care. Claude suggests these from the referral. A qualified coder should confirm them against the full record before you bill.</p>
      <ol class="icd-list">${i.icd10.map(icdRowHTML).join("")}</ol>
      <div><button type="button" class="btn small" data-icd-add>+ Add code</button></div>`)
    + sec("ltc", "Long-term care screen", `
      <p class="muted small">Whether the patient looks likely to meet nursing facility level of care, the standard for long-term care Medicaid. The facility's MDS assessment and your state's level-of-care review make the final call.</p>
      <div class="grid3">
        <label class="field">Likely to qualify<select data-k="ltcLikely">${[["", "Not screened"], ["likely", "Likely"], ["unclear", "Unclear: need more information"], ["unlikely", "Unlikely"]].map(([o, l]) => `<option value="${o}" ${o === i.ltcLikely ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        <label class="field">Daily activities needing hands-on help${TEXT("adlHelp", i.adlHelp, 'placeholder="e.g. bathing, dressing, transfers, toileting"')}</label>
        <label class="field">Memory and decision-making${TEXT("cognition", i.cognition, 'placeholder="e.g. moderate dementia, needs supervision"')}</label>
      </div>
      <label class="field">Why<textarea data-k="ltcReasons" rows="2" maxlength="1000">${esc(i.ltcReasons)}</textarea></label>
      <div class="grid3">
        <label class="field">Long-term care Medicaid application<select data-k="ltcApplication">${LTC_APPLICATION.map(([o, l]) => `<option value="${o}" ${o === i.ltcApplication ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        <label class="field">Application notes${TEXT("ltcNotes", i.ltcNotes, 'placeholder="Who is applying, case number, dates"')}</label>
        <div class="field end"><button type="button" class="btn small" data-ltc-request>Ask the facility to apply</button></div>
      </div>
      <div class="ltc-msg" hidden></div>`);
}

function icdRowHTML(c: IcdCode, n = 0) {
  return `<li class="icd-row">
    <input data-icd="code" value="${esc(c.code)}" maxlength="8" placeholder="Code" aria-label="ICD-10 code ${n + 1}">
    <input data-icd="description" value="${esc(c.description)}" maxlength="200" placeholder="Description">
    <input data-icd="why" value="${esc(c.why)}" maxlength="300" placeholder="Why it's in this position">
    <span class="icd-btns"><button type="button" class="link" data-icd-move="-1" title="Move up">↑</button><button type="button" class="link" data-icd-move="1" title="Move down">↓</button><button type="button" class="link" data-icd-del title="Remove">✕</button></span>
  </li>`;
}

/** Add, remove and reorder rows in the diagnosis code list. */
function bindIcdList(scope: HTMLElement, changed: () => void) {
  scope.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const list = scope.querySelector<HTMLOListElement>(".icd-list");
    if (!list) return;
    const row = t.closest<HTMLLIElement>(".icd-row");
    if (t.closest("[data-icd-add]")) list.insertAdjacentHTML("beforeend", icdRowHTML({ code: "", description: "", why: "" }));
    else if (row && t.closest("[data-icd-del]")) row.remove();
    else if (row && t.closest("[data-icd-move]")) {
      const up = t.closest<HTMLElement>("[data-icd-move]")!.dataset.icdMove === "-1";
      const other = up ? row.previousElementSibling : row.nextElementSibling;
      if (other) up ? other.before(row) : other.after(row);
    } else return;
    changed();
  });
}

/** A request to the referring facility to start the long-term care Medicaid application. */
function ltcRequestText(r: { source_contact: string | null; source: string | null; patient_initials: string | null }, i: Intake, agencyName: string) {
  const who = (r.source_contact || r.source || "there").split(",")[0].trim();
  const pt = (r.patient_initials || "this patient").replace(/\.$/, "");
  const why = [i.adlHelp && `needs hands-on help with ${i.adlHelp}`, i.cognition].filter(Boolean).join("; ");
  return `Hi ${who}, ${agencyName} is reviewing the referral for ${pt}. ${pt} appears to meet nursing facility level of care${why ? ` (${why})` : ""} and will likely need long-term care. Could your team start the long-term care Medicaid application, or connect us with the family or representative who will? Please send the case number once it's submitted so we can follow it. Thank you.`;
}

function bindLtcRequest(scope: HTMLElement, ref: () => { source_contact: string | null; source: string | null; patient_initials: string | null }, changed: () => void) {
  scope.addEventListener("click", (e) => {
    if (!(e.target as HTMLElement).closest("[data-ltc-request]")) return;
    const sel = scope.querySelector<HTMLSelectElement>('[data-k="ltcApplication"]')!;
    if (!sel.value) sel.value = "requested";
    const msg = scope.querySelector<HTMLElement>(".ltc-msg")!;
    msg.hidden = false;
    msg.innerHTML = `<div class="reply"><div class="reply-head"><b>Request to send to the facility</b><button type="button" class="btn small" data-copy-ltc>Copy</button></div><p>${esc(ltcRequestText(ref(), readIntake(scope), state.agency!.name))}</p></div>`;
    msg.querySelector<HTMLButtonElement>("[data-copy-ltc]")!.onclick = (ev) => {
      const b = ev.currentTarget as HTMLButtonElement;
      navigator.clipboard.writeText(msg.querySelector("p")!.textContent ?? "").then(() => { b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1500); });
    };
    changed();
  });
}

type RefLike = { source_contact: string | null; source: string | null; patient_initials: string | null; age: number | null; diagnosis: string | null; start_date: string | null; needs: string[]; status?: string };

/** A letter to the patient's primary care physician about this referral, asking for what the agency needs from them. */
function pcpLetterText(r: RefLike, i: Intake, agencyName: string, providerType: string) {
  const dr = i.pcpName ? (/^dr\.?\s/i.test(i.pcpName) ? i.pcpName : `Dr. ${i.pcpName}`) : "Doctor";
  const pt = (r.patient_initials || "your patient").replace(/\.$/, "");
  const dob = i.dob ? ` (DOB ${i.dob})` : "";
  const when = r.start_date ? ` with care to start ${formatDate(r.start_date)}` : "";
  const services = r.needs.map((n) => labelOf(SERVICES, n).toLowerCase()).join(", ");
  const codes = i.icd10.length ? `\n\nDiagnoses on the referral (ICD-10-CM, primary first): ${i.icd10.map((c) => `${c.code} ${c.description}`.trim()).join("; ")}.` : r.diagnosis ? `\n\nDiagnoses on the referral: ${r.diagnosis}.` : "";
  const asks = {
    home_health: "please confirm you will sign the home health plan of care (CMS-485) and certify the face-to-face encounter, and send any recent office notes, medication list and orders",
    hospice: "please let us know whether you will serve as attending physician and certify terminal illness, and send recent office notes, the medication list and any history supporting the prognosis",
    snf: "please send recent office notes, the medication list, advance directives and any history we should know for the nursing facility admission",
  }[providerType as "home_health" | "hospice" | "snf"] ?? "please send recent office notes and the medication list";
  return `${dr},

We're writing to let you know that your patient ${pt}${dob} was recently in the hospital${r.source ? ` (${r.source})` : ""} and has been referred to ${agencyName}${when}.${services ? ` Services requested: ${services}.` : ""}${codes}

The hospital discharge summary and referral clinicals are attached for your records.

To coordinate care, ${asks}.

Please reply to this message or call us with any questions.

Thank you,
${agencyName}`;
}

/** What to ask the patient or caregiver when the referral doesn't name a primary care physician. */
function askForPcpText(agencyName: string) {
  return `Hi, this is ${agencyName}. We're getting ready to care for you after your hospital stay. Who is your primary care doctor? We need their name, their practice, and their phone, fax or email, so we can send them your hospital discharge summary and keep them updated on your care.`;
}

function bindPcpLetter(scope: HTMLElement, ref: () => RefLike, changed: () => void) {
  scope.addEventListener("click", (e) => {
    if (!(e.target as HTMLElement).closest("[data-pcp-letter]")) return;
    const i = readIntake(scope);
    const box0 = scope.querySelector<HTMLElement>(".pcp-msg")!;
    if (!i.pcpName.trim()) {
      const ask = askForPcpText(state.agency!.name);
      box0.hidden = false;
      box0.innerHTML = `<div class="reply"><div class="reply-head"><b>No primary care physician in the referral. Ask the patient or caregiver:</b><button type="button" class="btn small" data-copy-ask>Copy</button></div>
        <p>${esc(ask)}</p><p class="muted small">Enter the doctor's details above, then press Write to the PCP again for the letter with the discharge summary.</p></div>`;
      box0.querySelector<HTMLButtonElement>("[data-copy-ask]")!.onclick = (ev) => {
        const b = ev.currentTarget as HTMLButtonElement;
        navigator.clipboard.writeText(ask).then(() => { b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1500); });
      };
      return;
    }
    const text = pcpLetterText(ref(), i, state.agency!.name, state.agency!.provider_type);
    const subject = `Referral for your patient ${(ref().patient_initials || "").replace(/\.$/, "")}`.trim();
    const box = scope.querySelector<HTMLElement>(".pcp-msg")!;
    box.hidden = false;
    box.innerHTML = `<div class="reply"><div class="reply-head"><b>Letter to the primary care physician</b>
        <span class="actions"><button type="button" class="btn small" data-copy-pcp>Copy</button>
        ${i.pcpEmail ? `<a class="btn small primary" href="mailto:${encodeURIComponent(i.pcpEmail)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}">Open in my email</a>` : ""}</span></div>
      <p style="white-space:pre-wrap">${esc(text)}</p>
      <p class="muted small">Attach the discharge summary and referral clinicals before sending, and send it by secure (encrypted) email or fax: it contains patient health information.${i.pcpEmail ? "" : " Add the PCP's email above to open it in your email."}</p></div>`;
    box.querySelector<HTMLButtonElement>("[data-copy-pcp]")!.onclick = (ev) => {
      const b = ev.currentTarget as HTMLButtonElement;
      navigator.clipboard.writeText(text).then(() => { b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1500); });
    };
    changed();
  });
}

function verifyBarHTML(k: VerifySection, v: Verification) {
  const done = v[k];
  return done
    ? `<span class="ok-text">Verified by ${esc(done.by)} on ${esc(new Date(done.at).toLocaleString())}${done.note ? `: ${esc(done.note)}` : ""}</span>
       <button type="button" class="link" data-unverify="${k}">Undo</button>`
    : `<input class="verify-note" placeholder="${k === "insurance" ? "How verified, e.g. called payer, ref #" : "Note (optional)"}" maxlength="300">
       <button type="button" class="btn small" data-mark="${k}">Mark verified</button>`;
}

function bindVerifyButtons(scope: HTMLElement, v: Verification, changed: () => void) {
  scope.onclick = (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-mark],[data-unverify]");
    if (!b) return;
    const k = (b.dataset.mark ?? b.dataset.unverify) as VerifySection;
    if (b.dataset.mark) {
      const note = scope.querySelector<HTMLInputElement>(`[data-verify="${k}"] .verify-note`)?.value.trim() ?? "";
      v[k] = { by: state.email || "staff", at: new Date().toISOString(), note };
    } else delete v[k];
    scope.querySelector(`[data-verify="${k}"]`)!.innerHTML = verifyBarHTML(k, v);
    changed();
  };
}

function readIntake(scope: HTMLElement): Intake {
  const out: Record<string, unknown> = {};
  scope.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-k]").forEach((el) => {
    const k = el.dataset.k!;
    out[k] = k === "nursingHomeStays" ? (el.value === "" ? null : Number(el.value)) : el.value.trim();
  });
  out.icd10 = [...scope.querySelectorAll<HTMLElement>(".icd-row")].map((row) => {
    const f = (n: string) => row.querySelector<HTMLInputElement>(`[data-icd="${n}"]`)!.value.trim();
    return { code: f("code"), description: f("description"), why: f("why") };
  });
  return normalizeIntake(out);
}

function writeIntake(scope: HTMLElement, i: Intake) {
  scope.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-k]").forEach((el) => {
    const val = i[el.dataset.k as keyof Intake];
    el.value = val == null ? "" : String(val);
  });
  const list = scope.querySelector(".icd-list");
  if (list) list.innerHTML = i.icd10.map(icdRowHTML).join("");
}

function bindIntakeEditor(box: HTMLDetailsElement) {
  const id = box.dataset.intake!;
  const r = state.referrals.find((x) => x.id === id);
  if (!r) return;
  const form = box.querySelector<HTMLFormElement>("form")!;
  const st = form.querySelector<HTMLElement>(".status")!;
  const v: Verification = structuredClone(r.verification);
  box.ontoggle = () => { if (box.open) state.openIntake = id; else if (state.openIntake === id) state.openIntake = ""; };
  form.oninput = () => form.classList.add("dirty");
  const save = async () => {
    st.textContent = "Saving…";
    st.classList.remove("err");
    const { error } = await supabase.from("referrals").update({ intake: readIntake(form), verification: v }).eq("id", id);
    if (error) { st.textContent = `Couldn't save: ${error.message}`; st.classList.add("err"); return; }
    form.classList.remove("dirty");
    await loadReferrals();
  };
  // Marking a section verified saves the checklist straight away.
  bindVerifyButtons(form, v, save);
  bindIcdList(form, () => form.classList.add("dirty"));
  bindLtcRequest(form, () => r, () => form.classList.add("dirty"));
  bindPcpLetter(form, () => r, () => {});
  form.onsubmit = (e) => { e.preventDefault(); save(); };
}

// ----- Reports: KPIs and referral conversion -----

const reportState = { days: "30", source: "", status: "", rows: [] as (MetricRow & { id: string; patient_initials: string | null; diagnosis: string | null })[], loadedFor: "" };
const pct = (x: number | null) => (x == null ? "–" : `${Math.round(x * 100)}%`);
const money = (x: number | null) => (x == null ? "–" : x.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }));

async function renderReports() {
  const key = `${state.agency!.id}:${reportState.days}`;
  if (reportState.loadedFor !== key) {
    $("#main").innerHTML = `<div class="panel"><p class="muted">Loading reports…</p></div>`;
    let q = supabase.from("referrals")
      .select("id, received_at, responded_at, responded_by, status, source, payer, patient_initials, diagnosis, recommendation, verification, intake")
      .eq("agency_id", state.agency!.id).order("received_at", { ascending: false }).limit(5000);
    if (reportState.days !== "all") q = q.gte("received_at", new Date(Date.now() - Number(reportState.days) * 86_400_000).toISOString());
    const { data, error } = await q;
    if (error) return banner(`Couldn't load reports: ${error.message}`);
    reportState.rows = (data ?? []) as typeof reportState.rows;
    reportState.loadedFor = key;
  }
  if (state.view !== "reports") return;
  const { data: members } = isManager() ? await supabase.from("memberships").select("user_id, email").eq("agency_id", state.agency!.id) : { data: [] };
  const who = new Map((members ?? []).map((m) => [m.user_id, m.email ?? "Team member"]));

  const all = reportState.rows;
  const bySource = reportState.source ? all.filter((r) => (r.source?.trim() || "Unknown source") === reportState.source) : all;
  const m = computeMetrics(bySource, { revenuePerAdmission: state.profile?.revenue_per_admission });
  const sourcesAll = computeMetrics(all).sources;
  const list = reportState.status ? bySource.filter((r) => r.status === reportState.status) : bySource;

  const tile = (label: string, value: string, sub = "") => `<div class="stat"><span>${label}</span><b>${value}</b>${sub ? `<small class="muted">${sub}</small>` : ""}</div>`;
  const groupTable = (title: string, groups: Group[], keyLabel: string, nameOf = (k: string) => k, clickable = false) => `
    <div class="panel"><h3>${title}</h3><div class="table-wrap"><table>
      <thead><tr><th>${keyLabel}</th><th class="num">Received</th><th class="num">Accepted</th><th class="num">Declined</th><th class="num">Open</th><th class="num">Conversion</th><th class="num">Median response</th></tr></thead>
      <tbody>${groups.length ? groups.map((g) => `<tr ${clickable ? `class="row-link" data-source="${esc(g.key)}" tabindex="0" title="Show only ${esc(g.key)}"` : ""}>
        <td>${esc(nameOf(g.key))}</td><td class="num">${g.received}</td><td class="num">${g.accepted}</td><td class="num">${g.declined}</td><td class="num">${g.open}</td>
        <td class="num"><b>${pct(g.acceptRate)}</b></td><td class="num">${g.medianMs == null ? "–" : mmss(g.medianMs)}</td></tr>`).join("")
        : `<tr><td colspan="7" class="muted">No referrals in this period.</td></tr>`}</tbody></table></div></div>`;
  const bars = (title: string, items: { label: string; count: number }[], empty: string) => {
    const max = Math.max(1, ...items.map((i) => i.count));
    return `<div class="panel"><h3>${title}</h3>${items.length ? `<div class="hbars">${items.map((i) => `
      <div class="hbar" title="${esc(i.label)}: ${i.count}"><span>${esc(i.label)}</span><i><em style="width:${(100 * i.count) / max}%"></em></i><b>${i.count}</b></div>`).join("")}</div>` : `<p class="muted">${empty}</p>`}</div>`;
  };
  const decided = m.accepted + m.declined;

  $("#main").innerHTML = `
    <div class="section-head"><h2>Reports</h2>
      <div class="filters">
        <label>Period <select id="r-days">${[["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"], ["365", "Last 12 months"], ["all", "All time"]].map(([v, l]) => `<option value="${v}" ${v === reportState.days ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        <label>Referral source <select id="r-source"><option value="">All sources</option>${sourcesAll.map((g) => `<option ${g.key === reportState.source ? "selected" : ""}>${esc(g.key)}</option>`).join("")}</select></label>
      </div></div>
    ${reportState.source ? `<p class="muted">Showing only referrals from <b>${esc(reportState.source)}</b>. <button class="link" id="r-clear">Show all sources</button></p>` : ""}
    <div class="stats">
      ${tile("Referrals received", String(m.received))}
      ${tile("Conversion (accepted)", pct(m.acceptRate), `${m.accepted} of ${decided} decided`)}
      ${tile("Median response", m.medianMs == null ? "–" : mmss(m.medianMs))}
      ${tile("Answered in 15 min", pct(m.withinSla))}
      ${tile("Waiting now", String(m.open), m.overdue ? `${m.overdue} overdue` : "")}
      ${tile("Insurance verified", pct(m.insuranceVerified))}
      ${tile("Est. revenue accepted", money(m.revenueWon), m.revenueWon == null ? "Set revenue per admission in Facility profile" : "")}
      ${tile("Est. revenue turned away", money(m.revenueTurnedAway))}
    </div>

    <div class="panel"><h3>Referral conversion</h3>
      <div class="funnel">${[["Received", m.received], ["Answered", decided], ["Accepted", m.accepted]].map(([l, n], i) => `
        <div class="hbar"><span>${l}</span><i><em style="width:${m.received ? (100 * Number(n)) / m.received : 0}%"></em></i><b>${n}${i && m.received ? ` <small class="muted">${pct(Number(n) / m.received)}</small>` : ""}</b></div>`).join("")}
        <div class="hbar"><span>Declined</span><i><em class="alt" style="width:${m.received ? (100 * m.declined) / m.received : 0}%"></em></i><b>${m.declined}</b></div>
      </div></div>

    ${weeklyChart(m.weeks)}
    ${reportState.source ? "" : groupTable("Referral sources: click one to isolate it", m.sources, "Source", undefined, true)}
    <div class="grid2">
      ${bars("Why referrals were declined", m.declineReasons.map((d) => ({ label: d.reason, count: d.count })), "No declined referrals in this period.")}
      ${bars("Clinical mix", m.clinical.map((c) => ({ label: c.flag, count: c.count })), "No high-acuity flags in this period.")}
    </div>
    ${groupTable("Payer mix", m.payers, "Payer")}
    ${isManager() ? groupTable("Team performance (who answered)", m.staff, "Team member", (k) => who.get(k) ?? "Former member") : ""}

    <div class="panel"><div class="section-head"><h3>Referrals</h3>
      <label class="filters">Status <select id="r-status">${[["", "All"], ["accepted", "Accepted"], ["declined", "Declined"], ["open", "Waiting"]].map(([v, l]) => `<option value="${v}" ${v === reportState.status ? "selected" : ""}>${l}</option>`).join("")}</select></label></div>
      <div class="table-wrap"><table><thead><tr><th>Received</th><th>Source</th><th>Patient</th><th>Payer</th><th>Status</th><th class="num">Response</th><th>Decline reasons</th></tr></thead><tbody>
      ${list.slice(0, 300).map((r) => {
        const t = r.responded_at ? Date.parse(r.responded_at) - Date.parse(r.received_at) : null;
        const why = r.status === "declined" ? (r.recommendation?.reasons ?? []).filter((x) => x.kind === "decline").map((x) => x.text).join("; ") || "Declined by staff" : "";
        return `<tr><td>${esc(new Date(r.received_at).toLocaleDateString())}</td><td>${esc(r.source || "Unknown")}</td><td>${esc(r.patient_initials || "–")}${r.diagnosis ? ` <span class="muted small">${esc(r.diagnosis)}</span>` : ""}</td>
          <td>${esc(r.payer ? labelOf(PAYERS, r.payer) : "Unknown")}</td>
          <td><span class="chip ${r.status === "accepted" ? "accept" : r.status === "declined" ? "decline" : "review"}">${r.status === "open" ? "Waiting" : r.status === "accepted" ? "Accepted" : "Declined"}</span></td>
          <td class="num">${t == null ? "–" : mmss(t)}</td><td class="small">${esc(why)}</td></tr>`;
      }).join("") || `<tr><td colspan="7" class="muted">No referrals match.</td></tr>`}
      </tbody></table></div>${list.length > 300 ? `<p class="muted small">Showing the latest 300 of ${list.length}.</p>` : ""}</div>`;

  $<HTMLSelectElement>("#r-days").onchange = (e) => { reportState.days = (e.target as HTMLSelectElement).value; renderReports(); };
  $<HTMLSelectElement>("#r-source").onchange = (e) => { reportState.source = (e.target as HTMLSelectElement).value; renderReports(); };
  $<HTMLSelectElement>("#r-status").onchange = (e) => { reportState.status = (e.target as HTMLSelectElement).value; renderReports(); };
  root.querySelector<HTMLButtonElement>("#r-clear")?.addEventListener("click", () => { reportState.source = ""; renderReports(); });
  root.querySelectorAll<HTMLElement>("[data-source]").forEach((tr) => {
    const go = () => { reportState.source = tr.dataset.source!; renderReports(); scrollTo({ top: 0 }); };
    tr.onclick = go;
    tr.onkeydown = (e) => { if (e.key === "Enter") go(); };
  });
  bindChartHover();
  // HIPAA access log: record which referrals this report listed.
  const ids = list.slice(0, 300).map((r) => r.id);
  if (ids.length) supabase.rpc("log_access", { p_agency: state.agency!.id, p_record_ids: ids, p_context: "reports" }).then(() => {});
}

/** Referrals received and accepted per week: grouped bars, legend, hover readout and a table view. */
function weeklyChart(weeks: { start: string; received: number; accepted: number }[]) {
  if (!weeks.length) return "";
  const W = 720, H = 220, padL = 32, padB = 28, padT = 10;
  const max = Math.max(1, ...weeks.map((w) => w.received));
  const step = (W - padL) / weeks.length;
  const bw = Math.max(3, Math.min(22, step / 2 - 4));
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / max);
  const ticks = [...new Set([0, Math.round(max / 2), max])];
  const bar = (x: number, v: number, cls: string) => {
    const top = y(v), h = H - padB - top;
    return h <= 0 ? "" : `<path class="${cls}" d="M${x},${H - padB} V${top + Math.min(4, h)} q0,-4 4,-4 h${bw - 8} q4,0 4,4 V${H - padB} Z"/>`;
  };
  return `<div class="panel"><div class="section-head"><h3>Referrals by week</h3>
      <div class="legend"><span><i class="s1"></i>Received</span><span><i class="s2"></i>Accepted</span></div></div>
    <div class="chart" id="wk-chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Referrals received and accepted per week">
      ${ticks.map((t) => `<line class="grid" x1="${padL}" x2="${W}" y1="${y(t)}" y2="${y(t)}"/><text class="axis" x="${padL - 6}" y="${y(t) + 4}" text-anchor="end">${t}</text>`).join("")}
      ${weeks.map((w, i) => {
        const cx = padL + step * i + step / 2;
        return `<g class="wk" data-i="${i}" tabindex="0" aria-label="Week of ${esc(formatDate(w.start))}: ${w.received} received, ${w.accepted} accepted">
          <rect class="hit" x="${cx - step / 2}" y="0" width="${step}" height="${H - padB}"/>
          ${bar(cx - bw - 1, w.received, "s1")}${bar(cx + 1, w.accepted, "s2")}
          ${weeks.length <= 14 || i % Math.ceil(weeks.length / 14) === 0 ? `<text class="axis" x="${cx}" y="${H - 8}" text-anchor="middle">${esc(formatDate(w.start))}</text>` : ""}
        </g>`;
      }).join("")}
    </svg><div class="tip" hidden></div></div>
    <details><summary class="small">Show as a table</summary><div class="table-wrap"><table><thead><tr><th>Week of</th><th class="num">Received</th><th class="num">Accepted</th></tr></thead>
      <tbody>${weeks.map((w) => `<tr><td>${esc(formatDate(w.start))}</td><td class="num">${w.received}</td><td class="num">${w.accepted}</td></tr>`).join("")}</tbody></table></div></details>
    <script type="application/json" id="wk-data">${JSON.stringify(weeks).replace(/</g, "\\u003c")}</script></div>`;
}

function bindChartHover() {
  const chart = root.querySelector<HTMLElement>("#wk-chart");
  const data = root.querySelector("#wk-data");
  if (!chart || !data) return;
  const weeks = JSON.parse(data.textContent ?? "[]") as { start: string; received: number; accepted: number }[];
  const tip = chart.querySelector<HTMLElement>(".tip")!;
  const show = (g: SVGGElement) => {
    const w = weeks[Number(g.dataset.i)];
    chart.querySelectorAll(".wk.on").forEach((x) => x.classList.remove("on"));
    g.classList.add("on");
    tip.innerHTML = `<b>Week of ${esc(formatDate(w.start))}</b><br><i class="s1"></i>Received ${w.received}<br><i class="s2"></i>Accepted ${w.accepted}`;
    const r = g.getBoundingClientRect(), c = chart.getBoundingClientRect();
    tip.hidden = false;
    tip.style.left = `${Math.min(c.width - 150, Math.max(0, r.left - c.left + r.width / 2 - 70))}px`;
  };
  chart.querySelectorAll<SVGGElement>(".wk").forEach((g) => { g.onpointerenter = () => show(g); g.onfocus = () => show(g); });
  chart.onpointerleave = () => { tip.hidden = true; chart.querySelectorAll(".wk.on").forEach((x) => x.classList.remove("on")); };
}

// ----- Facility profile -----

function renderProfile() {
  const p = state.profile ?? { open_slots: 0, service_area: [], services: [], payers: [] };
  const a = state.agency!;
  const ro = isManager() ? "" : "disabled";
  $("#main").innerHTML = `
    <form class="panel" id="pf" autocomplete="off">
      <div><h2>Facility profile</h2><p class="muted">What your business can actually take on. Every referral is checked against this.${isManager() ? "" : " Only owners and admins can change it."}</p></div>
      <div class="grid3">
        <label class="field">Business name<input id="p-name" value="${esc(a.name)}" maxlength="200" ${ro}></label>
        <label class="field">Provider type<select id="p-type" ${ro}>${PROVIDER_TYPES.map(([v, l]) => `<option value="${v}" ${v === a.provider_type ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        <label class="field">Open slots or beds right now<input id="p-slots" type="number" min="0" value="${p.open_slots}" ${ro}></label>
      </div>
      <div class="grid3"><label class="field">Average revenue per admission ($)<input id="p-rev" type="number" min="0" step="1" value="${p.revenue_per_admission ?? ""}" placeholder="e.g. 2500" ${ro}><small class="muted">Used for the revenue estimates on the Reports tab.</small></label></div>
      <label class="field">Service area (counties or cities, separated by commas)<input id="p-area" value="${esc(p.service_area.join(", "))}" ${ro}></label>
      <fieldset class="field"><legend>Services you provide</legend><div class="checks">${SERVICES.map(([v, l]) => `<label><input type="checkbox" name="svc" value="${v}" ${p.services.includes(v) ? "checked" : ""} ${ro}>${l}</label>`).join("")}</div></fieldset>
      <fieldset class="field"><legend>Payers you accept</legend><div class="checks">${PAYERS.map(([v, l]) => `<label><input type="checkbox" name="pay" value="${v}" ${p.payers.includes(v) ? "checked" : ""} ${ro}>${l}</label>`).join("")}</div></fieldset>
      ${isManager() ? `<div class="actions"><button class="btn primary">Save profile</button><span class="status" id="p-st" aria-live="polite"></span></div>` : ""}
    </form>`;
  $("#pf").onsubmit = saveProfile;
}

async function saveProfile(e: Event) {
  e.preventDefault();
  const a = state.agency!;
  const checked = (name: string) => [...root.querySelectorAll<HTMLInputElement>(`input[name="${name}"]:checked`)].map((i) => i.value);
  const name = $<HTMLInputElement>("#p-name").value.trim();
  const type = $<HTMLSelectElement>("#p-type").value;
  const profile = {
    open_slots: Number($<HTMLInputElement>("#p-slots").value || 0),
    service_area: $<HTMLInputElement>("#p-area").value.split(",").map((s) => s.trim()).filter(Boolean),
    services: checked("svc"),
    payers: checked("pay"),
    revenue_per_admission: $<HTMLInputElement>("#p-rev").value === "" ? null : Number($<HTMLInputElement>("#p-rev").value),
  };
  const agencyChanged = name !== a.name || type !== a.provider_type;
  const [r1, r2] = await Promise.all([
    supabase.from("facility_profiles").update(profile).eq("agency_id", a.id),
    agencyChanged ? supabase.from("agencies").update({ name, provider_type: type }).eq("id", a.id) : { error: null },
  ]);
  const err = r1.error ?? r2.error;
  if (err) return setStatus("#p-st", `Couldn't save: ${err.message}`, true);
  state.profile = profile;
  Object.assign(a, { name, provider_type: type });
  setStatus("#p-st", "Saved. Open referrals are re-checked against the new profile.");
}

// ----- Team -----

async function renderTeam() {
  const { data } = await supabase.from("memberships").select("user_id, role, email, created_at").eq("agency_id", state.agency!.id).order("created_at");
  const { data: { user } } = await supabase.auth.getUser();
  $("#main").innerHTML = `
    <div class="panel">
      <h2>Team</h2>
      <div class="table-wrap"><table><thead><tr><th>Email</th><th>Role</th><th>Added</th></tr></thead><tbody>
        ${(data ?? []).map((m) => `<tr><td>${esc(m.email ?? "Unknown")}${m.user_id === user?.id ? " (you)" : ""}</td><td>${esc(m.role)}</td><td>${esc(new Date(m.created_at).toLocaleDateString())}</td></tr>`).join("")}
      </tbody></table></div>
      ${isManager() ? `
      <form id="inv" class="invite">
        <h3>Invite someone</h3>
        <div class="grid3">
          <label class="field">Email<input id="inv-email" type="email" required></label>
          <label class="field">Role<select id="inv-role"><option value="staff">Staff: works referrals</option><option value="admin">Admin: also edits profile and team</option></select></label>
          <div class="field end"><button class="btn primary">Send invite</button></div>
        </div>
        <p class="status" id="inv-st" aria-live="polite"></p>
      </form>` : ""}
    </div>`;
  if (!isManager()) return;
  $("#inv").onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await supabase.functions.invoke("invite-member", {
      body: { agencyId: state.agency!.id, email: $<HTMLInputElement>("#inv-email").value, role: $<HTMLSelectElement>("#inv-role").value },
    });
    if (error) {
      const msg = error instanceof FunctionsHttpError ? (await error.context.json().catch(() => ({}))).error : null;
      return setStatus("#inv-st", msg ?? "The invite couldn't be sent.", true);
    }
    renderTeam();
  };
}

// ----- Activity log (owners and admins) -----

async function renderActivity() {
  const [{ data: rows }, { data: members }] = await Promise.all([
    supabase.from("audit_log").select("at, actor, action, table_name, record_ids, fields").eq("agency_id", state.agency!.id).order("at", { ascending: false }).limit(200),
    supabase.from("memberships").select("user_id, email").eq("agency_id", state.agency!.id),
  ]);
  const who = new Map((members ?? []).map((m) => [m.user_id, m.email]));
  const what = (r: { action: string; table_name: string | null; record_ids: string[] | null; fields: string[] | null }) => {
    const n = r.record_ids?.length ?? 0;
    switch (r.action) {
      case "view": return `Viewed ${n} referral${n === 1 ? "" : "s"}`;
      case "ai_extract": return "Had Claude read a referral";
      case "insert": return `Added ${r.table_name === "referrals" ? "a referral" : (r.table_name ?? "").replace(/_/g, " ")}`;
      case "update": return `Changed ${(r.table_name ?? "").replace(/_/g, " ")}: ${(r.fields ?? []).filter((f) => f !== "updated_at").join(", ")}`;
      default: return `${r.action} ${r.table_name ?? ""}`;
    }
  };
  $("#main").innerHTML = `
    <div class="panel">
      <div><h2>Activity log</h2><p class="muted">Who viewed or changed patient information. It lists which fields changed, never their contents. Latest 200 entries.</p></div>
      <div class="table-wrap"><table><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead><tbody>
        ${(rows ?? []).map((r) => `<tr><td class="mono">${esc(new Date(r.at).toLocaleString())}</td><td>${esc(who.get(r.actor) ?? "System")}</td><td>${esc(what(r))}</td></tr>`).join("")}
      </tbody></table></div>
    </div>`;
}

// ---------------------------------------------------------------------------
// Automatic sign-out after 15 minutes without activity
// ---------------------------------------------------------------------------

let idleTimer = 0;
function resetIdle() {
  clearTimeout(idleTimer);
  idleTimer = window.setTimeout(async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    await supabase.auth.signOut();
    renderSignIn("You were signed out after 15 minutes without activity.");
  }, IDLE_MS);
}
for (const ev of ["pointerdown", "keydown", "scroll", "touchstart"]) addEventListener(ev, resetIdle, { passive: true });
resetIdle();

setInterval(() => { if (state.view === "queue") tick(); }, 1000);

supabase.auth.onAuthStateChange((event) => {
  if (event === "SIGNED_OUT") {
    state.channel?.unsubscribe();
    Object.assign(state, { agency: null, agencies: [], referrals: [], profile: null, loggedIds: "" });
    renderSignIn();
  } else if (event === "SIGNED_IN" && !state.agency && !document.getElementById("code-f")) {
    // supabase-js also reports SIGNED_IN when the tab regains focus; don't redraw
    // the two-step screen under someone who is typing a code.
    setTimeout(route, 0); // supabase-js asks that its own calls wait until this callback returns
  } else if (event === "PASSWORD_RECOVERY") {
    state.needsPassword = true;
    renderSetPassword();
  }
});

route();
