// Exact parsing of money, hours and dates as people write them in
// spreadsheets. Everything is integer math: no floating point ever touches pay.
//
// Money and hours are stored in millionths (1 USDC = 1_000_000, 7.5 h = 7_500_000),
// the same precision as USDC itself.

export const MICRO = 1_000_000n;

/** "1234.5" -> 1234500000n. Accepts up to 6 decimals; rejects anything else. */
function decimalToMicro(s: string): bigint | null {
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) return null;
  const frac = (m[3] ?? "");
  if (frac.length > 6 && /[1-9]/.test(frac.slice(6))) {
    // More precision than USDC has: round half up at 6 decimals.
    const base = BigInt((m[2] || "0") + frac.slice(0, 6));
    const up = Number(frac[6]) >= 5 ? 1n : 0n;
    return (m[1] ? -1n : 1n) * (base + up);
  }
  const v = BigInt((m[2] || "0") + frac.slice(0, 6).padEnd(6, "0"));
  return m[1] ? -v : v;
}

/**
 * Money as written: "$1,234.50", "1234.5", "(12.00)" (accounting negative),
 * "-12", "USD 40", "40 USDC". Returns millionths, or null if it isn't money.
 */
export function parseMoney(raw: unknown): bigint | null {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (s === "" || s === "-" || s === "—") return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/\b(USD|USDC)\b/gi, "").replace(/[$\s]/g, "");
  if (s.startsWith("-")) { neg = !neg; s = s.slice(1); }
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  if (s.includes(",")) return null; // ambiguous (e.g. European "12,50"); refuse rather than guess
  const v = decimalToMicro(s);
  return v === null ? null : neg ? -v : v;
}

/**
 * Hours as written: "7.5", "7.50 hrs", "7:30" (h:mm), "7h 30m", "450 min".
 * Returns millionths of an hour, or null.
 */
export function parseHours(raw: unknown): bigint | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === "") return null;
  let m;
  if ((m = /^(\d+):([0-5]\d)(?::([0-5]\d))?$/.exec(s))) {
    return BigInt(m[1]) * MICRO + (BigInt(m[2]) * MICRO) / 60n + (BigInt(m[3] ?? "0") * MICRO) / 3600n;
  }
  if ((m = /^(\d+)\s*h(?:ours?|rs?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?$/.exec(s))) {
    return BigInt(m[1]) * MICRO + (BigInt(m[2] ?? "0") * MICRO) / 60n;
  }
  if ((m = /^(\d+(?:\.\d+)?)\s*m(?:in(?:utes?|s)?)?$/.exec(s))) {
    const minutes = decimalToMicro(m[1]);
    return minutes === null ? null : minutes / 60n;
  }
  if ((m = /^(-?\d*(?:\.\d+)?)\s*(?:h|hr|hrs|hours?)?$/.exec(s)) && m[1] !== "" && m[1] !== "-") {
    return decimalToMicro(m[1]);
  }
  return null;
}

/** Minutes of a break column: "30", "0:30", "30 min". */
export function parseBreakMinutes(raw: unknown): bigint | null {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const s = String(raw).trim().toLowerCase();
  if (/^\d+:\d\d$/.test(s)) return (parseHours(s) ?? 0n) * 60n;
  const m = /^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minutes)?$/.exec(s);
  return m ? decimalToMicro(m[1]) : null;
}

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (y: number, mo: number, d: number) => {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
};

/**
 * A calendar date as written: a spreadsheet Date cell, "2026-12-04",
 * "12/4/2026", "12/4/26", "Dec 4, 2026", or an Excel serial number.
 * US month/day order for slashes. Returns "YYYY-MM-DD" or null.
 */
export function parseDate(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) return isNaN(raw.getTime()) ? null : iso(raw.getUTCFullYear(), raw.getUTCMonth() + 1, raw.getUTCDate());
  const s = String(raw).trim();
  let m;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s))) return iso(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s))) return iso(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1], +m[2]);
  if ((m = /^(?:[a-z]{3,9},?\s+)?([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/i.exec(s))) {
    const mo = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m[1].slice(0, 3).toLowerCase());
    return mo < 0 ? null : iso(+m[3], mo + 1, +m[2]);
  }
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    // Excel serial date (days since 1899-12-30), only in a plausible range (1954-2119).
    const n = Math.floor(Number(s));
    if (n < 20000 || n > 80000) return null;
    const d = new Date(Date.UTC(1899, 11, 30) + n * 86_400_000);
    return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  return null;
}

/** A time of day: "9:00", "9:00 AM", "17:30", a Date cell, or an Excel day fraction. Minutes after midnight. */
export function parseTimeOfDay(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) return raw.getUTCHours() * 60 + raw.getUTCMinutes();
  const s = String(raw).trim().toLowerCase();
  let m;
  if ((m = /^(?:\d{4}-\d{2}-\d{2}[t ])?(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?$/.exec(s))) {
    let h = +m[1];
    const min = +m[2];
    if (m[3]) { if (h < 1 || h > 12) return null; h = (h % 12) + (m[3] === "pm" ? 12 : 0); }
    return h < 24 && min < 60 ? h * 60 + min : null;
  }
  if ((m = /^(\d{1,2})\s*(am|pm)$/.exec(s))) {
    const h = +m[1];
    return h >= 1 && h <= 12 ? ((h % 12) + (m[2] === "pm" ? 12 : 0)) * 60 : null;
  }
  if (/^0?\.\d+$/.test(s)) return Math.round(Number(s) * 1440) % 1440;
  return null;
}

/** hours x rate, rounded half up to the cent. Both in millionths. */
export function multiplyToCents(hoursMicro: bigint, rateMicro: bigint): bigint {
  const exact = hoursMicro * rateMicro; // millionths^2
  const cent = MICRO * 10_000n;          // one cent in millionths^2
  return ((exact + cent / 2n) / cent) * 10_000n;
}

/** Rounds millionths to the cent (half up). */
export function roundToCents(v: bigint): bigint {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const r = ((a + 5_000n) / 10_000n) * 10_000n;
  return neg ? -r : r;
}

/** "$1,234.50" from millionths. */
export function formatUsd(v: bigint): string {
  const neg = v < 0n;
  const cents = roundToCents(neg ? -v : v) / 10_000n;
  return `${neg ? "-" : ""}$${(cents / 100n).toLocaleString("en-US")}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/** "7.5" from millionths of an hour. */
export function formatHours(v: bigint): string {
  const whole = v / MICRO;
  const frac = (v % MICRO).toString().padStart(6, "0").replace(/0+$/, "").slice(0, 2);
  return frac ? `${whole}.${frac}` : `${whole}`;
}
