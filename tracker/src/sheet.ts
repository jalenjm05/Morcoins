// Reads a timesheet or payroll spreadsheet (CSV or Excel), works out which
// column is which, and checks the math on every row, with fixed rules and no AI.
//
// Nothing is imported here. The result is a report a person reviews; only
// rows without errors can then be imported, through Earnings.ingest.

import { createHash } from "node:crypto";
import readXlsxFile from "read-excel-file/node";
import type { Earnings, IncomingEarning } from "./earnings.ts";
import {
  formatHours, formatUsd, multiplyToCents, parseBreakMinutes, parseDate, parseHours, parseMoney, parseTimeOfDay, MICRO,
} from "./money.ts";

export type Cell = string | number | boolean | Date | null;

// ---- Reading files ----

/** RFC 4180 CSV (quotes, escaped quotes, newlines in quotes). Detects , ; or tab. */
export function parseCsv(text: string): string[][] {
  text = text.replace(/^﻿/, "");
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const delim = [",", ";", "\t"].map((d) => [d, firstLine.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** Reads the first non-empty sheet of an .xlsx/.csv file into rows of cells. */
export async function readTable(data: Buffer, filename: string): Promise<Cell[][]> {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".xls")) throw new Error("Old .xls files aren't supported. Save the file as .xlsx or .csv and upload it again.");
  if (lower.endsWith(".xlsx") || (data[0] === 0x50 && data[1] === 0x4b)) {
    // Keep numbers as their exact text, so money never passes through floating point.
    const sheets = await readXlsxFile<string>(data, { parseNumber: (s: string) => s });
    const sheet = sheets.find((s) => s.data.some((r) => r.some((c) => c !== null && String(c).trim() !== "")));
    if (!sheet) throw new Error("The spreadsheet is empty.");
    return sheet.data.map((r) => r.map((c) => (c === null ? null : (c as unknown) instanceof Date ? (c as unknown as Date) : (c as Cell))));
  }
  return parseCsv(data.toString("utf8"));
}

// ---- Working out the columns ----

export type Role =
  | "name" | "firstName" | "lastName" | "email" | "employeeId" | "shiftId" | "date"
  | "clockIn" | "clockOut" | "break" | "hours" | "otHours" | "rate" | "otRate" | "tips"
  | "gross" | "deductions" | "net";

/** Common header names in time-clock and payroll exports. Exact matches only, after normalizing. */
const SYNONYMS: Record<Role, string[]> = {
  name: ["name", "employee", "employee name", "worker", "worker name", "team member", "team member name", "staff", "staff name", "full name", "associate"],
  firstName: ["first name", "first", "given name"],
  lastName: ["last name", "last", "surname", "family name"],
  email: ["email", "e mail", "email address", "work email"],
  employeeId: ["employee id", "emp id", "employee #", "employee number", "emp #", "emp no", "badge", "badge id", "badge #", "payroll id", "staff id", "team member id", "worker id", "file #"],
  shiftId: ["shift id", "shift #", "timesheet id", "timecard id", "entry id", "punch id", "record id"],
  date: ["date", "work date", "shift date", "day", "worked on", "date worked"],
  clockIn: ["clock in", "in", "start", "start time", "time in", "punch in", "clock in time"],
  clockOut: ["clock out", "out", "end", "end time", "time out", "punch out", "clock out time"],
  break: ["break", "break minutes", "break mins", "unpaid break", "unpaid break minutes", "meal break", "break length"],
  hours: ["hours", "total hours", "hrs", "regular hours", "reg hours", "hours worked", "worked hours", "paid hours", "duration", "regular"],
  otHours: ["overtime hours", "ot hours", "ot hrs", "overtime", "ot"],
  rate: ["rate", "hourly rate", "pay rate", "wage", "hourly wage", "rate hr", "$ hr", "rate per hour", "base rate"],
  otRate: ["overtime rate", "ot rate", "ot pay rate"],
  tips: ["tips", "tip", "gratuity", "gratuities", "cash tips", "credit card tips"],
  gross: ["gross", "gross pay", "gross wages", "gross earnings", "earnings", "total pay", "total earnings", "wages", "pay"],
  deductions: ["deductions", "total deductions", "taxes", "tax", "withholding", "withholdings", "total taxes"],
  net: ["net", "net pay", "take home", "take home pay", "amount to pay", "payout", "pay out", "to pay", "net amount", "amount due", "amount"],
};

export const ROLE_LABELS: Record<Role, string> = {
  name: "Worker name", firstName: "First name", lastName: "Last name", email: "Email", employeeId: "Employee ID",
  shiftId: "Shift ID", date: "Date", clockIn: "Clock in", clockOut: "Clock out", break: "Break (minutes)",
  hours: "Hours", otHours: "Overtime hours", rate: "Hourly rate", otRate: "Overtime rate", tips: "Tips",
  gross: "Gross pay", deductions: "Deductions / taxes", net: "Take-home (net) pay",
};

const normalizeHeader = (h: unknown) =>
  String(h ?? "").toLowerCase().replace(/\(.*?\)/g, " ").replace(/[_\-/:.]/g, " ").replace(/[^a-z0-9#$ ]/g, "").replace(/\s+/g, " ").trim();

const roleFor = new Map<string, Role>();
for (const [role, names] of Object.entries(SYNONYMS) as [Role, string[]][]) for (const n of names) roleFor.set(n, role);

export type Mapping = Partial<Record<Role, number>>;

function detectHeader(rows: Cell[][]): { headerRow: number; mapping: Mapping } | null {
  let best: { headerRow: number; mapping: Mapping; score: number } | null = null;
  for (let r = 0; r < Math.min(rows.length, 25); r++) {
    const mapping: Mapping = {};
    rows[r].forEach((cell, c) => {
      const role = roleFor.get(normalizeHeader(cell));
      if (role && mapping[role] === undefined) mapping[role] = c;
    });
    const hasPerson = ["name", "firstName", "email", "employeeId"].some((k) => mapping[k as Role] !== undefined);
    const hasPay = ["net", "gross", "hours", "clockIn"].some((k) => mapping[k as Role] !== undefined);
    const score = Object.keys(mapping).length;
    if (hasPerson && hasPay && score >= 2 && (!best || score > best.score)) best = { headerRow: r, mapping, score };
  }
  return best && { headerRow: best.headerRow, mapping: best.mapping };
}

// ---- Checking every row ----

export type RowStatus = "ok" | "warning" | "error";

export interface RowReport {
  line: number; // 1-based row number as shown in the spreadsheet app
  status: RowStatus;
  worker: string; // as written in the sheet
  matchedWorker: string | null;
  date: string | null;
  hours: string | null;
  rate: string | null;
  gross: string | null;
  net: string | null;
  pay: string | null;
  messages: string[];
}

export interface SheetReport {
  ok: boolean;
  /** Why the whole file couldn't be read, if it couldn't. */
  error: string | null;
  headers: string[];
  headerRow: number | null; // 1-based
  mapping: Partial<Record<Role, { column: number; header: string }>>;
  /** Which column the payment amount comes from. */
  payBasis: "net" | "gross" | "hours_x_rate" | null;
  notices: string[];
  rows: RowReport[];
  totals: { rows: number; ok: number; warnings: number; errors: number; importable: number; payTotal: string };
  /** What would be imported (rows without errors). */
  items: IncomingEarning[];
}

export interface AnalyzeOptions {
  businessId: string;
  earnings: Earnings;
  /** Column overrides chosen by a person, by role -> column index (or -1 to ignore). */
  mapping?: Mapping;
  /** Date to use when the sheet has no date column (e.g. a pay-period summary). */
  defaultDate?: string;
  maxShiftPay?: bigint;
}

const CENT = 10_000n;
const MAX_ROWS = 5000;
const FEDERAL_MIN_WAGE = 7_250_000n;
const text = (c: Cell) => (c === null || c === undefined ? "" : c instanceof Date ? c.toISOString() : String(c).trim());
const fp = (parts: string[]) => "sheet:" + createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 24);

export function analyzeTable(rows: Cell[][], opts: AnalyzeOptions): SheetReport {
  const empty = (error: string): SheetReport => ({
    ok: false, error, headers: [], headerRow: null, mapping: {}, payBasis: null, notices: [], rows: [],
    totals: { rows: 0, ok: 0, warnings: 0, errors: 0, importable: 0, payTotal: "$0.00" }, items: [],
  });
  rows = rows.filter((r) => Array.isArray(r));
  if (rows.length === 0) return empty("The file is empty.");

  const detected = detectHeader(rows);
  if (!detected && !opts.mapping) {
    return { ...empty("We couldn't find the column headers. The sheet needs a header row with at least a worker column (name, email or employee ID) and a pay column (net pay, gross pay, hours, or clock in/out). You can also pick the columns yourself."), headers: rows[0].map(text), headerRow: 1 };
  }
  const headerRow = detected?.headerRow ?? 0;
  const mapping: Mapping = { ...(detected?.mapping ?? {}) };
  for (const [role, col] of Object.entries(opts.mapping ?? {}) as [Role, number][]) {
    if (col === -1 || col === null) delete mapping[role]; else mapping[role] = col;
  }
  const headers = rows[headerRow].map(text);
  const get = (r: Cell[], role: Role): Cell => (mapping[role] === undefined ? null : r[mapping[role]!] ?? null);

  const notices: string[] = [];
  const payBasis: SheetReport["payBasis"] =
    mapping.net !== undefined ? "net" : mapping.gross !== undefined ? "gross" : (mapping.hours !== undefined || mapping.clockIn !== undefined) && mapping.rate !== undefined ? "hours_x_rate" : null;
  if (!payBasis) return { ...empty("We found the workers but no way to tell what to pay. Add a take-home (net) pay column, or gross pay, or hours and an hourly rate."), headers, headerRow: headerRow + 1 };
  if (payBasis !== "net") {
    notices.push(`This sheet has no take-home (net) pay column, so these are ${payBasis === "gross" ? "gross pay" : "hours × rate"} amounts, before taxes. Workers can only pull an estimated share early; the rest is settled when payroll confirms each paycheck.`);
  }
  if (mapping.date === undefined) {
    if (opts.defaultDate && parseDate(opts.defaultDate)) notices.push(`No date column, so every row uses ${parseDate(opts.defaultDate)}.`);
    else notices.push("No date column. Choose the work date for this sheet, or add a date column.");
  }
  if (mapping.shiftId === undefined) {
    notices.push("No shift ID column. If you correct a row and upload again, we match it by worker, date and order within the day, so keep rows in the same order.");
  }

  const maxPay = opts.maxShiftPay ?? opts.earnings.maxShiftPay;
  const reports: RowReport[] = [];
  const items: IncomingEarning[] = [];
  const dupKeys = new Map<string, number>();
  const occurrences = new Map<string, number>();
  const sums = { hours: 0n, gross: 0n, net: 0n };
  let totalsRow: { line: number; hours: bigint | null; gross: bigint | null; net: bigint | null } | null = null;

  const dataRows = rows.slice(headerRow + 1);
  if (dataRows.length > MAX_ROWS) return { ...empty(`That's ${dataRows.length} rows; the limit is ${MAX_ROWS} per upload. Split the file and upload each part.`), headers, headerRow: headerRow + 1 };

  dataRows.forEach((r, i) => {
    const line = headerRow + i + 2;
    if (r.every((c) => text(c) === "")) return;

    const nameCell = text(get(r, "name")) || [text(get(r, "firstName")), text(get(r, "lastName"))].filter(Boolean).join(" ");
    const email = text(get(r, "email"));
    const empId = text(get(r, "employeeId"));
    const firstText = r.map(text).find((x) => x !== "") ?? "";

    // A totals row: labeled "Total", or numbers with nobody named.
    if (/^(grand\s+)?totals?\b/i.test(firstText) || /^(grand\s+)?totals?\b/i.test(nameCell) || (!nameCell && !email && !empId)) {
      totalsRow = { line, hours: parseHours(get(r, "hours")), gross: parseMoney(get(r, "gross")), net: parseMoney(get(r, "net")) };
      return;
    }

    const messages: string[] = [];
    let status = "ok" as RowStatus; // changed by err()/warn() below
    const err = (m: string) => { messages.push(m); status = "error"; };
    const warn = (m: string) => { messages.push(m); if (status === "ok") status = "warning"; };

    // Date.
    const date = mapping.date !== undefined ? parseDate(get(r, "date")) : opts.defaultDate ? parseDate(opts.defaultDate) : null;
    if (mapping.date !== undefined && !date) err(text(get(r, "date")) ? `Can't read the date "${text(get(r, "date"))}". Use a format like 12/04/2026 or 2026-12-04.` : "Missing date.");
    if (mapping.date === undefined && !date) err("No work date (choose one for the sheet).");

    // Hours: from the hours column and/or clock times.
    const hoursCol = mapping.hours !== undefined ? parseHours(get(r, "hours")) : null;
    if (mapping.hours !== undefined && text(get(r, "hours")) && hoursCol === null) err(`Can't read hours "${text(get(r, "hours"))}".`);
    let clockHours: bigint | null = null;
    if (mapping.clockIn !== undefined && mapping.clockOut !== undefined) {
      const tin = parseTimeOfDay(get(r, "clockIn")), tout = parseTimeOfDay(get(r, "clockOut"));
      if (tin !== null && tout !== null) {
        let minutes = BigInt((tout - tin + 1440) % 1440) * MICRO;
        const brk = mapping.break !== undefined ? parseBreakMinutes(get(r, "break")) ?? 0n : 0n;
        minutes -= brk;
        clockHours = minutes / 60n;
        if (tout < tin) warn("Shift goes past midnight; counted as ending the next day.");
      } else if (text(get(r, "clockIn")) || text(get(r, "clockOut"))) {
        err("Can't read the clock in/out times.");
      }
    }
    const hours = hoursCol ?? clockHours;
    if (hoursCol !== null && clockHours !== null) {
      const diff = hoursCol > clockHours ? hoursCol - clockHours : clockHours - hoursCol;
      if (diff > MICRO / 60n) err(`Hours say ${formatHours(hoursCol)} but clock in/out${mapping.break !== undefined ? " minus break" : ""} is ${formatHours(clockHours)}.`);
    }
    if (hours !== null) {
      if (hours <= 0n) err("Hours must be more than 0.");
      else if (hours > 16n * MICRO) warn(`${formatHours(hours)} hours in one shift. Double-check this.`);
    }

    // Rates and pay columns.
    const rate = mapping.rate !== undefined ? parseMoney(get(r, "rate")) : null;
    if (mapping.rate !== undefined && text(get(r, "rate")) && rate === null) err(`Can't read the rate "${text(get(r, "rate"))}".`);
    if (rate !== null && rate > 0n && rate < FEDERAL_MIN_WAGE) warn(`Rate ${formatUsd(rate)}/hr is below the federal minimum wage ($7.25). Fine for tipped roles, otherwise check it.`);
    const otHours = mapping.otHours !== undefined ? parseHours(get(r, "otHours")) ?? 0n : 0n;
    const otRate = mapping.otRate !== undefined ? parseMoney(get(r, "otRate")) : null;
    const tips = mapping.tips !== undefined ? parseMoney(get(r, "tips")) ?? 0n : 0n;
    const gross = mapping.gross !== undefined ? parseMoney(get(r, "gross")) : null;
    if (mapping.gross !== undefined && text(get(r, "gross")) && gross === null) err(`Can't read gross pay "${text(get(r, "gross"))}".`);
    const deductions = mapping.deductions !== undefined ? parseMoney(get(r, "deductions")) : null;
    const net = mapping.net !== undefined ? parseMoney(get(r, "net")) : null;
    if (mapping.net !== undefined && text(get(r, "net")) && net === null) err(`Can't read take-home pay "${text(get(r, "net"))}".`);

    // The math, checked to the cent.
    let expectedGross: bigint | null = null;
    if (hours !== null && rate !== null) {
      expectedGross = multiplyToCents(hours, rate) + tips;
      if (otHours > 0n) {
        if (otRate !== null) expectedGross += multiplyToCents(otHours, otRate);
        else { expectedGross = null; warn("Has overtime hours but no overtime rate, so we can't check gross pay."); }
      }
    }
    if (gross !== null && expectedGross !== null) {
      const d = gross - expectedGross;
      if (d > CENT || d < -CENT) {
        const parts = [`${formatHours(hours!)} h × ${formatUsd(rate!)}`];
        if (otHours > 0n && otRate !== null) parts.push(`${formatHours(otHours)} OT h × ${formatUsd(otRate)}`);
        if (tips) parts.push(`${formatUsd(tips)} tips`);
        err(`Gross pay is ${formatUsd(gross)} but ${parts.join(" + ")} = ${formatUsd(expectedGross)} (off by ${formatUsd(d < 0n ? -d : d)}).`);
      }
    }
    if (net !== null && gross !== null && deductions !== null) {
      const expectedNet = gross - (deductions < 0n ? -deductions : deductions);
      const d = net - expectedNet;
      if (d > CENT || d < -CENT) err(`Take-home pay is ${formatUsd(net)} but gross ${formatUsd(gross)} − deductions ${formatUsd(deductions < 0n ? -deductions : deductions)} = ${formatUsd(expectedNet)}.`);
    } else if (net !== null && gross !== null && net > gross) {
      err(`Take-home pay ${formatUsd(net)} is more than gross pay ${formatUsd(gross)}.`);
    }

    // What we would actually pay.
    const pay = payBasis === "net" ? net : payBasis === "gross" ? gross : expectedGross;
    if (pay === null) { if (status !== "error") err(payBasis === "net" ? "Missing take-home pay." : payBasis === "gross" ? "Missing gross pay." : "Missing hours or rate."); }
    else if (pay <= 0n) err("Amount to pay must be more than $0.");
    else if (pay > maxPay) err(`${formatUsd(pay)} is over the ${formatUsd(maxPay)} per-shift safety limit. Contact Morcoin to confirm.`);
    else if (pay % CENT !== 0n) err("Amount has fractions of a cent.");

    // Who.
    const who = { email: email || undefined, externalId: empId || undefined, name: nameCell || undefined };
    const { worker, problem } = opts.earnings.resolveWorker(opts.businessId, "spreadsheet", who);
    if (!worker) err(problem!);

    // Duplicates inside the file.
    if (worker && date && pay !== null) {
      const key = [worker.id, date, text(get(r, "clockIn")), hours?.toString() ?? "", pay.toString()].join("|");
      const first = dupKeys.get(key);
      if (first) err(`Looks like a duplicate of row ${first} (same worker, date, hours and pay).`);
      else dupKeys.set(key, line);
    }

    if (hoursCol !== null) sums.hours += hoursCol;
    if (gross !== null) sums.gross += gross;
    if (net !== null) sums.net += net;

    reports.push({
      line, status, worker: nameCell || email || empId, matchedWorker: worker?.name ?? null, date,
      hours: hours === null ? null : formatHours(hours), rate: rate === null ? null : formatUsd(rate),
      gross: gross === null ? (expectedGross === null ? null : formatUsd(expectedGross)) : formatUsd(gross),
      net: net === null ? null : formatUsd(net), pay: pay === null ? null : formatUsd(pay), messages,
    });

    if (status !== "error" && worker && date && pay !== null) {
      const shiftId = text(get(r, "shiftId"));
      let ref: string;
      if (shiftId) ref = "shift:" + shiftId;
      else {
        // Stable across corrections: worker + date + clock-in (if any) + order within that day.
        const base = [worker.id, date, text(get(r, "clockIn"))].join("|");
        const n = (occurrences.get(base) ?? 0) + 1;
        occurrences.set(base, n);
        ref = fp([base, String(n)]);
      }
      items.push({ sourceRef: ref, worker: who, workDate: date, hours, rate, amount: pay, basis: payBasis === "net" ? "net" : "gross", gross: gross ?? expectedGross ?? null });
    }
  });

  // Does the sheet's own total row add up?
  const t = totalsRow as { line: number; hours: bigint | null; gross: bigint | null; net: bigint | null } | null;
  if (t) {
    const checks: [string, bigint | null, bigint, (v: bigint) => string][] = [
      ["take-home pay", t.net, sums.net, formatUsd], ["gross pay", t.gross, sums.gross, formatUsd], ["hours", t.hours, sums.hours, formatHours],
    ];
    const tolerance = (label: string) => (label === "hours" ? MICRO / 60n : CENT);
    let checked = false;
    for (const [label, stated, actual, fmt] of checks) {
      if (stated === null) continue;
      checked = true;
      const d = stated - actual;
      if (d > tolerance(label) || d < -tolerance(label)) {
        notices.push(`The total row (row ${t.line}) says ${label} is ${fmt(stated)}, but the rows add up to ${fmt(actual)}. A row may be missing or the total formula may be wrong.`);
      }
    }
    if (checked && !notices.some((n) => n.startsWith("The total row"))) notices.push(`The sheet's total row (row ${t.line}) matches the rows.`);
  }

  const ok = reports.filter((r) => r.status === "ok").length;
  const warnings = reports.filter((r) => r.status === "warning").length;
  const errors = reports.filter((r) => r.status === "error").length;
  const payTotal = items.reduce((s, it) => s + it.amount, 0n);
  const mappingOut: SheetReport["mapping"] = {};
  for (const [role, col] of Object.entries(mapping) as [Role, number][]) mappingOut[role] = { column: col, header: headers[col] ?? `Column ${col + 1}` };

  return {
    ok: true, error: null, headers, headerRow: headerRow + 1, mapping: mappingOut, payBasis, notices, rows: reports,
    totals: { rows: reports.length, ok, warnings, errors, importable: items.length, payTotal: formatUsd(payTotal) },
    items,
  };
}

export async function analyzeFile(data: Buffer, filename: string, opts: AnalyzeOptions): Promise<SheetReport> {
  let rows: Cell[][];
  try {
    rows = await readTable(data, filename);
  } catch (e) {
    const message = e instanceof Error && e.message ? e.message : "";
    const friendly = /xls files aren't supported|empty/i.test(message) ? message : "We couldn't read that file. Upload a .csv or .xlsx spreadsheet.";
    return { ...analyzeTable([], opts), error: friendly };
  }
  return analyzeTable(rows, opts);
}
