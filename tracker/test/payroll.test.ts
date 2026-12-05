import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts } from "../src/accounts.ts";
import { Earnings } from "../src/earnings.ts";
import { Payroll, periodFor } from "../src/payroll.ts";
import { formatUsd, parseMoney } from "../src/money.ts";

const $ = (s: string) => parseMoney(s)!;
const usd = formatUsd;

function world() {
  const accounts = new Accounts(join(mkdtempSync(join(tmpdir(), "morcoin-pay-")), "a.db"));
  const earnings = new Earnings(accounts);
  const payroll = new Payroll(earnings);
  const bean = accounts.addBusiness("Bean There Coffee", "0x1111111111111111111111111111111111111111");
  const maya = accounts.addUser({ email: "maya@example.com", name: "Maya Johnson", role: "worker", businessId: bean.id, wallet: "0x5555555555555555555555555555555555555555" });
  const luis = accounts.addUser({ email: "luis@example.com", name: "Luis Ortega", role: "worker", businessId: bean.id, wallet: "0x6666666666666666666666666666666666666666" });
  // Two-week periods starting Sunday Nov 29, 2026; paid the Thursday after (5 days later).
  payroll.setSchedule({ businessId: bean.id, frequency: "biweekly", anchor: "2026-11-29", paydayLagDays: 5, accessBps: 9000, defaultWithholdingBps: 3000 });
  const shift = (ref: string, email: string, date: string, gross: string, basis: "gross" | "net" = "gross") =>
    earnings.ingest(bean.id, "api", [{ sourceRef: ref, worker: { email }, workDate: date, amount: $(gross), basis }], "test", "t");
  return { accounts, earnings, payroll, bean, maya, luis, shift };
}

test("periods: weekly, biweekly, semimonthly and monthly calendars", () => {
  const bi = { frequency: "biweekly" as const, anchor: "2026-11-29", paydayLagDays: 5 };
  assert.deepEqual(periodFor(bi, "2026-12-12"), { start: "2026-11-29", end: "2026-12-12", payday: "2026-12-17" });
  assert.deepEqual(periodFor(bi, "2026-12-13"), { start: "2026-12-13", end: "2026-12-26", payday: "2026-12-31" });
  assert.deepEqual(periodFor(bi, "2026-11-28"), { start: "2026-11-15", end: "2026-11-28", payday: "2026-12-03" }, "dates before the anchor");
  assert.deepEqual(periodFor({ ...bi, frequency: "weekly" }, "2027-01-01"), { start: "2026-12-27", end: "2027-01-02", payday: "2027-01-07" });
  assert.deepEqual(periodFor({ ...bi, frequency: "semimonthly", paydayLagDays: 0 }, "2028-02-20"), { start: "2028-02-16", end: "2028-02-29", payday: "2028-02-29" }, "leap year");
  assert.deepEqual(periodFor({ ...bi, frequency: "semimonthly", paydayLagDays: 0 }, "2026-12-15"), { start: "2026-12-01", end: "2026-12-15", payday: "2026-12-15" });
  assert.deepEqual(periodFor({ ...bi, frequency: "monthly", paydayLagDays: 3 }, "2026-12-31"), { start: "2026-12-01", end: "2026-12-31", payday: "2027-01-03" });
});

test("estimate: 90% of cautious take-home pay can be pulled early", () => {
  const w = world();
  w.shift("a", "maya@example.com", "2026-12-01", "176.00");
  w.shift("b", "maya@example.com", "2026-12-02", "132.00");
  const p = w.payroll.paycheck(w.maya.id, "2026-12-03", "2026-12-03");
  assert.equal(p.state, "open");
  assert.equal(usd(p.approvedGross), "$308.00");
  assert.equal(usd(p.estimate.takeHome), "$215.60"); // 308 × 70%
  assert.equal(usd(p.estimate.pullable), "$194.04"); // 90% of it
  assert.equal(p.estimate.withholdingSource, "business default");
  assert.deepEqual(p.estimate.lines, [
    "$308.00 gross − 30% taken out (business default) = $215.60",
    "= $215.60 estimated take-home pay",
    "Can pull early: 90% of $215.60 = $194.04; the rest arrives on payday",
  ]);
});

test("pulls: can't exceed what's available, and the paycheck shows what's left", () => {
  const w = world();
  w.shift("a", "maya@example.com", "2026-12-01", "176.00");
  w.shift("b", "maya@example.com", "2026-12-02", "132.00");
  w.payroll.requestPull(w.maya.id, $("100"), "2026-12-03");
  assert.equal(usd(w.payroll.available(w.maya.id, "2026-12-03")), "$94.04");
  assert.throws(() => w.payroll.requestPull(w.maya.id, $("94.05"), "2026-12-03"), /up to \$94\.04/);
  assert.throws(() => w.payroll.requestPull(w.maya.id, $("0.50"), "2026-12-03"), /smallest pull/);
  assert.throws(() => w.payroll.requestPull(w.maya.id, 1_234_567n, "2026-12-03"), /whole cents/);

  // A new shift raises what's available.
  w.shift("c", "maya@example.com", "2026-12-05", "110.00");
  assert.equal(usd(w.payroll.available(w.maya.id, "2026-12-06")), "$163.34"); // 418 × 70% × 90% − 100

  // Payroll confirms the real paycheck: what's left = take-home − pulled.
  const r = w.payroll.confirmPaycheck(w.bean.id, "payroll", { worker: { email: "maya@example.com" }, periodDate: "2026-12-12", gross: $("418"), taxes: $("63.18"), deductions: $("25"), net: $("329.82") }, "rosa");
  assert.equal(r.result, "confirmed");
  assert.equal(usd((r as any).leftOnPayday), "$229.82");
  assert.deepEqual((r as any).warnings, []);
  const p = w.payroll.paycheck(w.maya.id, "2026-12-01", "2026-12-17");
  assert.equal(p.state, "confirmed");
  assert.equal(p.available, 0n);
  assert.deepEqual(w.payroll.dueOnPayday("2026-12-16"), []);
  assert.deepEqual(w.payroll.dueOnPayday("2026-12-17").map((d) => [d.workerName, usd(d.amount)]), [["Maya Johnson", "$229.82"]]);
});

test("confirming: the numbers must add up to the cent, and can't be changed silently", () => {
  const w = world();
  w.shift("a", "maya@example.com", "2026-12-01", "418.00");
  const base = { worker: { email: "maya@example.com" }, periodDate: "2026-12-12", gross: $("418"), taxes: $("60"), deductions: $("25"), net: $("329.82") };
  const bad = w.payroll.confirmPaycheck(w.bean.id, "payroll", base, "rosa");
  assert.equal(bad.result, "rejected");
  assert.match((bad as any).reason, /gross \$418\.00 − taxes \$60\.00 − deductions \$25\.00 = \$333\.00, but take-home pay says \$329\.82 \(off by \$3\.18\)/);
  assert.match((w.payroll.confirmPaycheck(w.bean.id, "payroll", { ...base, taxes: null, deductions: null, net: $("500") }, "rosa") as any).reason, /more than gross/);
  assert.match((w.payroll.confirmPaycheck(w.bean.id, "payroll", { ...base, worker: { email: "x@y.com" } }, "rosa") as any).reason, /no worker/);

  const ok = { ...base, taxes: $("63.18") };
  assert.equal(w.payroll.confirmPaycheck(w.bean.id, "payroll", ok, "rosa").result, "confirmed");
  assert.equal(w.payroll.confirmPaycheck(w.bean.id, "payroll", ok, "rosa").result, "unchanged", "re-sending is harmless");
  assert.equal(w.payroll.confirmPaycheck(w.bean.id, "payroll", { ...ok, taxes: $("53.18"), net: $("339.82") }, "rosa").result, "conflict");

  // Shifts in a confirmed period are locked.
  const edit = w.earnings.ingest(w.bean.id, "api", [{ sourceRef: "a", worker: { email: "maya@example.com" }, workDate: "2026-12-01", amount: $("500"), basis: "gross" }], "t", "t");
  assert.equal(edit.conflicts, 1);
  assert.match((edit.outcomes[0] as any).reason, /pay period 2026-11-29 to 2026-12-12 is closed/);
  const late = w.earnings.ingest(w.bean.id, "api", [{ sourceRef: "z", worker: { email: "maya@example.com" }, workDate: "2026-12-10", amount: $("50"), basis: "gross" }], "t", "t");
  assert.equal(late.conflicts, 1, "a new shift can't be added to a closed period either");
});

test("payroll gross that doesn't match approved shifts is flagged", () => {
  const w = world();
  w.shift("a", "maya@example.com", "2026-12-01", "400.00");
  const r = w.payroll.confirmPaycheck(w.bean.id, "payroll", { worker: { email: "maya@example.com" }, periodDate: "2026-12-12", gross: $("440"), net: $("360") }, "rosa") as any;
  assert.match(r.warnings[0], /\$40\.00 more than the \$400\.00 of shifts approved/);
});

test("estimates learn from confirmed paychecks, always erring cautious", () => {
  const w = world();
  w.shift("a", "maya@example.com", "2026-12-01", "418.00");
  w.payroll.confirmPaycheck(w.bean.id, "payroll", { worker: { email: "maya@example.com" }, periodDate: "2026-12-01", gross: $("418"), taxes: $("63.18"), deductions: $("25"), net: $("329.82") }, "rosa");
  w.shift("b", "maya@example.com", "2026-12-14", "200.00");
  const p = w.payroll.paycheck(w.maya.id, "2026-12-14", "2026-12-15");
  assert.equal(p.estimate.withholdingSource, "recent paychecks");
  assert.equal(p.estimate.taxBps, 1512, "63.18 / 418 = 15.115%, rounded up");
  assert.equal(p.estimate.withholdingBps, 2110, "cross-check: 88.18 / 418 taken out in total");
  assert.equal(usd(p.estimate.fixedDeductions), "$25.00");
  assert.equal(usd(p.estimate.takeHome), "$144.76"); // 200 × 84.88% − 25
  assert.equal(usd(p.estimate.pullable), "$130.28"); // 90% of 144.76, rounded down
});

test("contractors and per-worker settings", () => {
  const w = world();
  w.payroll.setWorkerSettings(w.luis.id, { withholdingBps: 0 });
  w.shift("a", "luis@example.com", "2026-12-01", "99.99");
  const p = w.payroll.paycheck(w.luis.id, "2026-12-01", "2026-12-02");
  assert.equal(usd(p.estimate.takeHome), "$99.99");
  assert.equal(usd(p.estimate.pullable), "$89.99", "rounded down, never up");
});

test("take-home amounts stated by the business are used as-is", () => {
  const w = world();
  w.shift("a", "maya@example.com", "2026-12-01", "153.00", "net");
  w.shift("b", "maya@example.com", "2026-12-02", "100.00", "gross");
  const p = w.payroll.paycheck(w.maya.id, "2026-12-01", "2026-12-02");
  assert.equal(usd(p.estimate.takeHome), "$223.00"); // 153 + 100 × 70%
  assert.equal(usd(p.estimate.pullable), "$200.70");
  assert.equal(p.shiftsWithoutGross, 1);
});

test("after payday, nothing more can be pulled until payroll confirms", () => {
  const w = world();
  w.shift("a", "maya@example.com", "2026-12-01", "300.00");
  const p = w.payroll.paycheck(w.maya.id, "2026-12-01", "2026-12-17");
  assert.equal(p.state, "awaiting_payroll");
  assert.equal(p.available, 0n);
  assert.equal(w.payroll.awaitingPayroll(w.bean.id, "2026-12-17").length, 1);
});

test("pulls span periods oldest first; a failed pull is given back", () => {
  const w = world();
  w.shift("a", "maya@example.com", "2026-12-10", "100.00"); // period 1: $63 pullable
  w.shift("b", "maya@example.com", "2026-12-14", "200.00"); // period 2: $126 pullable
  const r = w.payroll.requestPull(w.maya.id, $("70"), "2026-12-14");
  assert.deepEqual(r.allocations.map((a) => [a.periodStart, usd(a.amount)]), [["2026-11-29", "$63.00"], ["2026-12-13", "$7.00"]]);
  // Payroll for period 1: $80 take-home, $63 already pulled, $17 left, sent at once on payday.
  const c = w.payroll.confirmPaycheck(w.bean.id, "payroll", { worker: { email: "maya@example.com" }, periodDate: "2026-12-12", gross: $("100"), net: $("80") }, "rosa") as any;
  assert.equal(usd(c.leftOnPayday), "$17.00");
  // The pull fails on-chain: the $63 goes back to period 1's payday, the $7 back to period 2.
  w.payroll.setPullStatus(r.pullId, "failed");
  assert.deepEqual(w.payroll.dueOnPayday("2026-12-17").map((d) => usd(d.amount)), ["$80.00"]);
  // Period 2 is now estimated from the confirmed paycheck (20% withheld): 200 × 80% × 90%.
  assert.equal(usd(w.payroll.available(w.maya.id, "2026-12-14")), "$144.00");
  assert.throws(() => w.payroll.setPullStatus(r.pullId, "paid"), /can't become paid/);
});

test("if pulls ever exceed the real paycheck, the shortfall is recorded, not taken", () => {
  const w = world();
  w.payroll.setWorkerSettings(w.maya.id, { withholdingBps: 0 });
  w.shift("a", "maya@example.com", "2026-12-01", "200.00");
  w.payroll.requestPull(w.maya.id, $("100"), "2026-12-02");
  // An unexpected garnishment leaves only $60 take-home.
  const r = w.payroll.confirmPaycheck(w.bean.id, "payroll", { worker: { email: "maya@example.com" }, periodDate: "2026-12-01", gross: $("200"), taxes: $("15.30"), deductions: $("124.70"), net: $("60") }, "rosa") as any;
  assert.equal(r.leftOnPayday, 0n);
  assert.equal(usd(r.shortfall), "$40.00");
  assert.match(r.warnings.at(-1), /Nothing will be taken from future pay automatically/);
  assert.deepEqual(w.payroll.dueOnPayday("2027-01-01"), []);
});

test("schedule can't be changed under existing pulls", () => {
  const w = world();
  w.shift("a", "maya@example.com", "2026-12-01", "200.00");
  w.payroll.requestPull(w.maya.id, $("20"), "2026-12-02");
  assert.throws(() => w.payroll.setSchedule({ businessId: w.bean.id, frequency: "weekly", anchor: "2026-11-29", paydayLagDays: 5, accessBps: 5000, defaultWithholdingBps: 3000 }), /needs Morcoin support/);
  assert.throws(() => w.payroll.setSchedule({ businessId: w.bean.id, frequency: "biweekly", anchor: "2026-11-29", paydayLagDays: 5, accessBps: 10_001, defaultWithholdingBps: 3000 }), /0% to 100%/);
  // Changing only the shares is fine.
  w.payroll.setSchedule({ businessId: w.bean.id, frequency: "biweekly", anchor: "2026-11-29", paydayLagDays: 5, accessBps: 4000, defaultWithholdingBps: 3000 });
  assert.ok(w.payroll.history().some((e) => e.action === "pull requested"));
});

test("a worker's rate from their regular paycheck: each day's work after taxes", () => {
  const w = world();
  // Maya's last biweekly paycheck before Morcoin: $20/h × 80 h.
  const r = w.payroll.setRateFromPaycheck(w.maya.id, { gross: $("1600"), taxes: $("286"), deductions: $("50"), net: $("1264") });
  assert.equal(r.takeHomeBps, 7900, "1264 / 1600 = 79% take-home");
  assert.equal(r.taxBps, 1788, "286 / 1600 = 17.875%, rounded up");
  assert.throws(() => w.payroll.setRateFromPaycheck(w.maya.id, { gross: $("1600"), taxes: $("286"), deductions: $("50"), net: $("1300") }), /doesn't add up/);

  // A full 8-hour day at $20/h. The $50 per-paycheck deduction comes out of the first day in full.
  w.earnings.ingest(w.bean.id, "api", [{ sourceRef: "d1", worker: { email: "maya@example.com" }, workDate: "2026-12-01", hours: 8_000_000n, rate: $("20"), amount: $("160"), basis: "gross", gross: $("160") }], "t", "t");
  const p = w.payroll.paycheck(w.maya.id, "2026-12-01", "2026-12-01");
  assert.deepEqual(p.days.map((d) => [d.date, usd(d.gross!), usd(d.takeHome)]), [["2026-12-01", "$160.00", "$131.39"]]);
  assert.deepEqual(p.estimate.lines, [
    "$160.00 gross",
    "− $28.61 taxes (17.88% of gross)",
    "− $50.00 Deductions (per paycheck, taken out in full up front)",
    "= $81.39 estimated take-home pay",
    "Can pull early: 90% of $81.39 = $73.25; the rest arrives on payday",
  ]);

  // Ten such days: within 8 cents of the real paycheck, on the low side.
  for (let i = 2; i <= 10; i++) {
    const day = `2026-12-${String(i < 6 ? i : i + 2).padStart(2, "0")}`;
    w.earnings.ingest(w.bean.id, "api", [{ sourceRef: `d${i}`, worker: { email: "maya@example.com" }, workDate: day, amount: $("160"), basis: "gross", gross: $("160") }], "t", "t");
  }
  const full = w.payroll.paycheck(w.maya.id, "2026-12-01", "2026-12-01");
  assert.equal(usd(full.estimate.takeHome), "$1,263.92");
  assert.equal(usd(full.available), "$1,137.52");
  w.payroll.requestPull(w.maya.id, full.available, "2026-12-12");
  const c = w.payroll.confirmPaycheck(w.bean.id, "payroll", { worker: { email: "maya@example.com" }, periodDate: "2026-12-12", gross: $("1600"), taxes: $("286"), deductions: $("50"), net: $("1264") }, "rosa") as any;
  assert.equal(usd(c.leftOnPayday), "$126.48", "the held-back part arrives at once on payday");
  assert.deepEqual(c.warnings, []);
});

test("deductions: itemized flat and percent, checked against the paycheck", () => {
  const w = world();
  const items = [
    { name: "Health insurance", perPaycheck: $("50") },
    { name: "401(k)", percentBps: 500 },
  ];
  // 5% of 1600 = 80; 50 + 80 = 130 total deductions.
  assert.throws(() => w.payroll.setRateFromPaycheck(w.maya.id, { gross: $("1600"), taxes: $("286"), deductions: $("120"), net: $("1194"), items }), /add up to \$130\.00 on this paycheck, but the deductions total is \$120\.00/);
  w.payroll.setRateFromPaycheck(w.maya.id, { gross: $("1600"), taxes: $("286"), deductions: $("130"), net: $("1184"), items });
  w.shift("a", "maya@example.com", "2026-12-01", "800.00");
  const p = w.payroll.paycheck(w.maya.id, "2026-12-01", "2026-12-02");
  // 800 − 143.04 tax − 50 − 40 = 566.96; cross-check 800 × 74% = 592
  assert.deepEqual(p.estimate.deductions.map((d) => [d.name, d.kind, usd(d.amount)]), [["401(k)", "percent", "$40.00"], ["Health insurance", "per paycheck", "$50.00"]]);
  assert.equal(usd(p.estimate.takeHome), "$566.96");

  // A garnishment starts: the business updates the list and the limit drops at once.
  w.payroll.setDeductions(w.maya.id, [...items, { name: "Wage garnishment", perPaycheck: $("200") }]);
  assert.equal(usd(w.payroll.paycheck(w.maya.id, "2026-12-01", "2026-12-02").estimate.takeHome), "$366.96");
  assert.throws(() => w.payroll.setDeductions(w.maya.id, [{ name: "x", percentBps: 0 }]), /percent/);
});

test("deductions: pay above the usual paycheck is assumed taxed at a higher bracket", () => {
  const w = world();
  w.payroll.setRateFromPaycheck(w.maya.id, { gross: $("1000"), taxes: $("150"), deductions: $("0"), net: $("850") });
  w.shift("a", "maya@example.com", "2026-12-01", "1500.00");
  const p = w.payroll.paycheck(w.maya.id, "2026-12-01", "2026-12-02");
  // 1500 × 15% = 225, plus (1500 − 1000) × (40% − 15%) = 125 more.
  assert.ok(p.estimate.lines.includes("− $125.00 extra tax assumed on $500.00 above the usual $1,000.00 paycheck (at least 40%)"));
  assert.equal(usd(p.estimate.takeHome), "$1,150.00");
});

test("deductions payroll shows but the list misses are learned, and flagged", () => {
  const w = world();
  w.payroll.setRateFromPaycheck(w.maya.id, { gross: $("1000"), taxes: $("150"), deductions: $("50"), net: $("800"), items: [{ name: "Health insurance", perPaycheck: $("50") }] });
  w.shift("a", "maya@example.com", "2026-12-01", "1000.00");
  const c = w.payroll.confirmPaycheck(w.bean.id, "payroll", { worker: { email: "maya@example.com" }, periodDate: "2026-12-01", gross: $("1000"), taxes: $("150"), deductions: $("125"), net: $("725") }, "rosa") as any;
  assert.ok(c.warnings.some((x: string) => /Deductions were \$75\.00 more than the deductions on file/.test(x)));
  assert.ok(c.warnings.some((x: string) => /came in below Morcoin's estimate/.test(x)));
  w.shift("b", "maya@example.com", "2026-12-14", "1000.00");
  const next = w.payroll.paycheck(w.maya.id, "2026-12-14", "2026-12-15");
  assert.ok(next.estimate.deductions.some((d) => d.name === "Other deductions seen on recent paychecks" && d.amount === $("75")));
  assert.equal(usd(next.estimate.takeHome), "$725.00");
});
