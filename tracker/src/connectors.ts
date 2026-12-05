// Connectors turn what another system says about approved shifts into
// IncomingEarning items. Every connector is a pure, deterministic function of
// the data it is given: no guessing, no AI. Anything it can't read exactly is
// rejected with a reason, never "fixed".
//
// Data arrives one of three ways, all through the same ingest path:
//   1. The Morcoin earnings API (POST /api/v1/earnings), for payroll tools,
//      Zapier/Make, or a business's own code.
//   2. A system's own export or webhook body, posted to
//      POST /api/v1/connectors/<id> and translated here.
//   3. Spreadsheet upload (sheet.ts), for everyone else.

import type { IncomingEarning } from "./earnings.ts";
import { MICRO, parseDate, parseHours, parseMoney } from "./money.ts";

export interface ConnectorResult {
  items: IncomingEarning[];
  /** Records we refused to translate, with the reason. They are not imported. */
  skipped: { ref: string; reason: string }[];
  /** What the amounts mean, shown to whoever sends the data. */
  basis: "net" | "gross";
}

export interface Connector {
  id: string;
  name: string;
  /** "ready": translator built and tested against documented sample data.
   *  "planned": needs a partner/developer account to build and test. */
  status: "ready" | "planned";
  /** What a business needs to do to connect. */
  howTo: string;
  translate?: (payload: unknown) => ConnectorResult;
}

class Bad extends Error {}
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "");

// ---------------------------------------------------------------------------
// Morcoin's own format. Amounts are decimal strings (or plain JSON numbers) in
// dollars; they are parsed exactly, never as floating point.
//
// { "shifts": [ { "id": "shift-123", "worker": { "email": "maya@example.com" },
//                 "date": "2026-12-04", "hours": "7.5", "rate": "22.00",
//                 "amount": "153.00", "note": "optional", "cancelled": false } ] }
// ---------------------------------------------------------------------------
function translateMorcoin(payload: unknown): ConnectorResult {
  const p = obj(payload);
  const list = Array.isArray(p.shifts) ? p.shifts : Array.isArray(p.earnings) ? p.earnings : Array.isArray(payload) ? (payload as unknown[]) : null;
  if (!list) throw new Bad('Expected a JSON body like { "shifts": [ ... ] }.');
  if (list.length > 5000) throw new Bad("Send at most 5,000 shifts per request.");
  const out: ConnectorResult = { items: [], skipped: [], basis: "net" };
  list.forEach((raw: unknown, i: number) => {
    const s = obj(raw);
    const ref = str(s.id) || `#${i + 1}`;
    try {
      if (!str(s.id)) throw new Bad('Every shift needs your own unique "id", so re-sending it never pays twice.');
      const w = obj(s.worker);
      const worker = { email: str(w.email) || undefined, externalId: str(w.employeeId ?? w.employee_id ?? w.id) || undefined, name: str(w.name) || undefined };
      if (!worker.email && !worker.externalId && !worker.name) throw new Bad('Missing "worker" (email, employeeId or name).');
      const workDate = parseDate(str(s.date));
      if (!workDate) throw new Bad(`Can't read "date" ${JSON.stringify(s.date ?? null)}. Use YYYY-MM-DD.`);
      const amount = parseMoney(str(s.amount));
      if (amount === null) throw new Bad(`Can't read "amount" ${JSON.stringify(s.amount ?? null)}. Use a decimal string like "153.00".`);
      const hours = s.hours === undefined || s.hours === null ? null : parseHours(str(s.hours));
      if (s.hours !== undefined && s.hours !== null && hours === null) throw new Bad(`Can't read "hours" ${JSON.stringify(s.hours)}.`);
      const rate = s.rate === undefined || s.rate === null ? null : parseMoney(str(s.rate));
      if (s.rate !== undefined && s.rate !== null && rate === null) throw new Bad(`Can't read "rate" ${JSON.stringify(s.rate)}.`);
      const basis = s.basis === "gross" ? "gross" : "net";
      const gross = s.gross === undefined || s.gross === null ? null : parseMoney(str(s.gross));
      if (s.gross !== undefined && s.gross !== null && gross === null) throw new Bad(`Can't read "gross" ${JSON.stringify(s.gross)}.`);
      out.items.push({ sourceRef: str(s.id), worker, workDate, hours, rate, amount, basis, gross, cancelled: s.cancelled === true, note: str(s.note) || undefined });
    } catch (e) {
      if (!(e instanceof Bad)) throw e;
      out.skipped.push({ ref, reason: e.message });
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// Square (Labor API). Accepts the body of a timecard/shift search or a single
// webhook object: { "timecards": [...] }, { "shifts": [...] }, or
// { "data": { "object": { "timecard" | "shift": {...} } } }.
//
// Square records hours and wage, not take-home pay: the amount is
//   paid time × hourly rate + declared cash tips   (gross, before taxes).
// Only CLOSED (clocked-out) records are used. Workers are matched by
// team_member_id, which must be linked to a Morcoin worker once.
//
// Field names follow Square's public Labor API docs. Verify against a Square
// sandbox account before relying on it with real pay.
// ---------------------------------------------------------------------------
function translateSquare(payload: unknown): ConnectorResult {
  const p = obj(payload);
  const webhookObj = obj(obj(p.data).object);
  const list: unknown[] =
    Array.isArray(p.timecards) ? p.timecards :
    Array.isArray(p.shifts) ? p.shifts :
    webhookObj.timecard ? [webhookObj.timecard] :
    webhookObj.shift ? [webhookObj.shift] :
    p.team_member_id ? [p] : [];
  if (list.length === 0 && !Array.isArray(p.timecards) && !Array.isArray(p.shifts)) {
    throw new Bad("Expected a Square timecard search result or webhook body.");
  }
  const out: ConnectorResult = { items: [], skipped: [], basis: "gross" };
  for (const raw of list) {
    const t = obj(raw);
    const ref = str(t.id) || "(no id)";
    try {
      if (!str(t.id)) throw new Bad("Record has no id.");
      if (t.status !== "CLOSED") throw new Bad("Still clocked in; it will be imported once the worker clocks out.");
      const member = str(t.team_member_id ?? t.employee_id);
      if (!member) throw new Bad("No team_member_id.");
      const start = Date.parse(str(t.start_at));
      const end = Date.parse(str(t.end_at));
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Bad("Missing or invalid start_at/end_at.");
      let unpaidMs = 0;
      for (const b of Array.isArray(t.breaks) ? t.breaks : []) {
        const br = obj(b);
        if (br.is_paid === true) continue;
        const bs = Date.parse(str(br.start_at));
        const be = Date.parse(str(br.end_at));
        if (!Number.isFinite(bs) || !Number.isFinite(be) || be < bs) throw new Bad("A break has no valid end time.");
        unpaidMs += be - bs;
      }
      const seconds = BigInt(Math.round((end - start - unpaidMs) / 1000));
      if (seconds <= 0n) throw new Bad("Paid time is zero.");
      const hourly = obj(obj(t.wage).hourly_rate);
      if (hourly.currency !== undefined && hourly.currency !== "USD") throw new Bad(`Wage is in ${hourly.currency}, not USD.`);
      if (!Number.isInteger(hourly.amount) || hourly.amount < 0) throw new Bad("No hourly wage on this record. Set a wage for the job in Square.");
      const rateCents = BigInt(hourly.amount);
      const tips = obj(t.declared_cash_tip_money);
      const tipCents = Number.isInteger(tips.amount) && tips.amount > 0 ? BigInt(tips.amount) : 0n;
      // cents = seconds × rate / 3600, rounded half up.
      const payCents = (seconds * rateCents * 2n + 3600n) / 7200n + tipCents;
      const workDate = parseDate(str(t.start_at).slice(0, 10)); // the shift's local date as Square wrote it
      if (!workDate) throw new Bad("Invalid start_at date.");
      out.items.push({
        sourceRef: `square:${t.id}`,
        worker: { externalId: member },
        workDate,
        hours: (seconds * MICRO) / 3600n,
        rate: rateCents * 10_000n,
        amount: payCents * 10_000n,
        basis: "gross",
        note: tipCents > 0n ? `Square: includes $${(tipCents / 100n)}.${String(tipCents % 100n).padStart(2, "0")} cash tips; gross before taxes` : "Square: gross before taxes",
      });
    } catch (e) {
      if (!(e instanceof Bad)) throw e;
      out.skipped.push({ ref, reason: e.message });
    }
  }
  return out;
}

const viaApi = "Until a direct connection is built, send approved shifts through the Morcoin earnings API (for example with Zapier or Make), or upload the payroll or timesheet export as a spreadsheet.";

export const CONNECTORS: Connector[] = [
  { id: "morcoin", name: "Morcoin earnings API", status: "ready", translate: translateMorcoin,
    howTo: "POST approved shifts as JSON to /api/v1/earnings with the business's API key. Works from payroll tools, Zapier, Make, or your own code." },
  { id: "square", name: "Square (Team / Labor)", status: "ready", translate: translateSquare,
    howTo: "POST Square timecard data or webhooks to /api/v1/connectors/square with the business's API key. Link each Square team member to a worker once. Amounts are gross (hours × wage + cash tips)." },
  { id: "spreadsheet", name: "Spreadsheet (.csv / .xlsx)", status: "ready",
    howTo: "Managers upload any timesheet or payroll export on the Import page. Morcoin checks the math before anything is approved." },
  { id: "gusto", name: "Gusto", status: "planned", howTo: viaApi },
  { id: "quickbooks-time", name: "QuickBooks Time / QuickBooks Payroll", status: "planned", howTo: viaApi },
  { id: "adp", name: "ADP (RUN / Workforce Now)", status: "planned", howTo: viaApi },
  { id: "paychex", name: "Paychex Flex", status: "planned", howTo: viaApi },
  { id: "toast", name: "Toast Payroll & Team", status: "planned", howTo: viaApi },
  { id: "7shifts", name: "7shifts", status: "planned", howTo: viaApi },
  { id: "homebase", name: "Homebase", status: "planned", howTo: viaApi },
  { id: "when-i-work", name: "When I Work", status: "planned", howTo: viaApi },
  { id: "deputy", name: "Deputy", status: "planned", howTo: viaApi },
];

export function connector(id: string): Connector | undefined {
  return CONNECTORS.find((c) => c.id === id);
}

/** Translates a payload, or throws an Error whose message is safe to show the sender. */
export function translate(id: string, payload: unknown): ConnectorResult {
  const c = connector(id);
  if (!c) throw new Error(`Unknown connector "${id}".`);
  if (!c.translate) throw new Error(`${c.name} isn't connected yet. ${c.howTo}`);
  try {
    return c.translate(payload);
  } catch (e) {
    if (e instanceof Bad) throw new Error(e.message);
    throw e;
  }
}
