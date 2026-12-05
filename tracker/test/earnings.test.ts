import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts } from "../src/accounts.ts";
import { Earnings, type IncomingEarning } from "../src/earnings.ts";
import { analyzeFile, analyzeTable, parseCsv } from "../src/sheet.ts";
import { formatUsd, multiplyToCents, parseDate, parseHours, parseMoney, parseTimeOfDay } from "../src/money.ts";

const M = (dollars: string) => parseMoney(dollars)!;

function world() {
  const accounts = new Accounts(join(mkdtempSync(join(tmpdir(), "morcoin-earn-")), "a.db"));
  const earnings = new Earnings(accounts);
  const bean = accounts.addBusiness("Bean There Coffee", "0x1111111111111111111111111111111111111111");
  const gym = accounts.addBusiness("Northside Fitness", "0x2222222222222222222222222222222222222222");
  const maya = accounts.addUser({ email: "maya@example.com", name: "Maya Johnson", role: "worker", businessId: bean.id, wallet: "0x5555555555555555555555555555555555555555" });
  const luis = accounts.addUser({ email: "luis@example.com", name: "Luis Ortega", role: "worker", businessId: bean.id, wallet: "0x6666666666666666666666666666666666666666" });
  const priya = accounts.addUser({ email: "priya@example.com", name: "Priya Shah", role: "worker", businessId: bean.id, wallet: "0x7777777777777777777777777777777777777777" });
  const devon = accounts.addUser({ email: "devon@example.com", name: "Devon Carter", role: "worker", businessId: gym.id, wallet: "0x8888888888888888888888888888888888888888" });
  return { accounts, earnings, bean, gym, maya, luis, priya, devon };
}

// ---- Exact parsing ----

test("money: parses what people write, exactly", () => {
  assert.equal(parseMoney("$1,234.50"), 1_234_500_000n);
  assert.equal(parseMoney("1234.5"), 1_234_500_000n);
  assert.equal(parseMoney("(12.00)"), -12_000_000n);
  assert.equal(parseMoney("-$3"), -3_000_000n);
  assert.equal(parseMoney("40 USDC"), 40_000_000n);
  assert.equal(parseMoney("0.1"), 100_000n);
  assert.equal(parseMoney("12,50"), null, "ambiguous decimal comma is refused, not guessed");
  assert.equal(parseMoney("abc"), null);
  assert.equal(parseMoney(""), null);
});

test("money: hours in every common format", () => {
  assert.equal(parseHours("7.5"), 7_500_000n);
  assert.equal(parseHours("7:30"), 7_500_000n);
  assert.equal(parseHours("7h 30m"), 7_500_000n);
  assert.equal(parseHours("7.50 hrs"), 7_500_000n);
  assert.equal(parseHours("450 min"), 7_500_000n);
  assert.equal(parseHours("8:20"), 8_333_333n);
  assert.equal(parseHours("lots"), null);
});

test("money: dates and times", () => {
  assert.equal(parseDate("12/4/2026"), "2026-12-04");
  assert.equal(parseDate("12/04/26"), "2026-12-04");
  assert.equal(parseDate("2026-12-04"), "2026-12-04");
  assert.equal(parseDate("Dec 4, 2026"), "2026-12-04");
  assert.equal(parseDate("Friday, December 4, 2026"), "2026-12-04");
  assert.equal(parseDate("46360"), "2026-12-04", "Excel serial date");
  assert.equal(parseDate("13/04/2026"), null, "no month 13: refused, not swapped");
  assert.equal(parseDate("2/30/2026"), null);
  assert.equal(parseTimeOfDay("3:30 PM"), 15 * 60 + 30);
  assert.equal(parseTimeOfDay("12:00 AM"), 0);
  assert.equal(parseTimeOfDay("17:45"), 17 * 60 + 45);
});

test("money: hours x rate rounds half up to the cent", () => {
  assert.equal(formatUsd(multiplyToCents(parseHours("8:20")!, M("19.50"))), "$162.50");
  assert.equal(formatUsd(multiplyToCents(M("7.333333"), M("21"))), "$154.00");
  assert.equal(formatUsd(multiplyToCents(M("1.005"), M("1"))), "$1.01");
});

// ---- Spreadsheet analysis ----

test("sheet: a clean export passes every check, including its own total row", async () => {
  const w = world();
  const r = await analyzeFile(readFileSync("examples/timesheet-clean.csv"), "timesheet-clean.csv", { businessId: w.bean.id, earnings: w.earnings });
  assert.equal(r.error, null);
  assert.equal(r.headerRow, 4, "header found below the title rows");
  assert.equal(r.payBasis, "net");
  assert.deepEqual(r.rows.map((x) => x.status), ["ok", "ok", "ok", "ok"]);
  assert.equal(r.totals.payTotal, "$548.03");
  assert.ok(r.notices.some((n) => /total row \(row 9\) matches/.test(n)));
  assert.deepEqual(r.items.map((i) => [i.worker.email, i.workDate, formatUsd(i.amount)]), [
    ["maya@example.com", "2026-12-01", "$165.32"],
    ["luis@example.com", "2026-12-01", "$109.65"],
    ["priya@example.com", "2026-12-02", "$153.00"],
    ["maya@example.com", "2026-12-02", "$120.06"],
  ]);
});

test("sheet: catches the math and data mistakes managers make", async () => {
  const w = world();
  const r = await analyzeFile(readFileSync("examples/timesheet-with-mistakes.csv"), "x.csv", { businessId: w.bean.id, earnings: w.earnings });
  const byLine = Object.fromEntries(r.rows.map((x) => [x.line, x]));
  assert.match(byLine[2].messages.join(" "), /Gross pay is \$186\.00 but 8 h × \$22\.00 = \$176\.00 \(off by \$10\.00\)/);
  assert.match(byLine[3].messages.join(" "), /Hours say 7 but clock in\/out minus break is 6/);
  assert.match(byLine[4].messages.join(" "), /Take-home pay is \$163\.00 but gross \$180\.00 − deductions \$27\.00 = \$153\.00/);
  assert.match(byLine[5].messages.join(" "), /"Jordan Lee" isn't a worker|no worker with email jordan@example.com/);
  assert.equal(byLine[6].status, "ok");
  assert.match(byLine[7].messages.join(" "), /duplicate of row 6/);
  assert.match(byLine[8].messages.join(" "), /Can't read the date "13\/04\/2026"/);
  assert.ok(r.notices.some((n) => /says take-home pay is \$800\.00, but the rows add up to \$705\.72/.test(n)));
  assert.equal(r.totals.errors, 6);
  assert.equal(r.items.length, 1, "only the one clean row can be imported");
});

test("sheet: reads a real .xlsx file, including date cells", async () => {
  const w = world();
  const r = await analyzeFile(readFileSync("test/fixtures/hours.xlsx"), "hours.xlsx", { businessId: w.bean.id, earnings: w.earnings });
  assert.equal(r.error, null);
  assert.deepEqual(r.rows.map((x) => [x.matchedWorker, x.date, x.hours, x.pay, x.status]), [
    ["Maya Johnson", "2026-12-04", "7.5", "$140.25", "ok"],
    ["Luis Ortega", "2026-12-04", "6", "$99.45", "ok"],
  ]);
});

test("sheet: without a net column it says so plainly before paying gross", () => {
  const w = world();
  const rows = parseCsv("Name,Date,Hours,Rate\nMaya Johnson,2026-12-04,5,22\n");
  const r = analyzeTable(rows, { businessId: w.bean.id, earnings: w.earnings });
  assert.equal(r.payBasis, "hours_x_rate");
  assert.ok(r.notices[0].includes("no take-home (net) pay column"));
  assert.equal(formatUsd(r.items[0].amount), "$110.00");
});

test("sheet: a sheet with no dates uses the date the uploader picks", () => {
  const w = world();
  const rows = parseCsv("Employee,Net Pay\nMaya Johnson,$120.00\n");
  assert.equal(analyzeTable(rows, { businessId: w.bean.id, earnings: w.earnings }).items.length, 0);
  const r = analyzeTable(rows, { businessId: w.bean.id, earnings: w.earnings, defaultDate: "2026-12-04" });
  assert.equal(r.items[0].workDate, "2026-12-04");
});

test("sheet: a person can fix the column mapping when headers are unusual", () => {
  const w = world();
  const rows = parseCsv("Who,When,Payout USD\nMaya Johnson,2026-12-04,120\n");
  assert.ok(analyzeTable(rows, { businessId: w.bean.id, earnings: w.earnings }).error);
  const r = analyzeTable(rows, { businessId: w.bean.id, earnings: w.earnings, mapping: { name: 0, date: 1, net: 2 } });
  assert.equal(r.error, null);
  assert.equal(formatUsd(r.items[0].amount), "$120.00");
});

test("sheet: workers are matched only within the uploading business", () => {
  const w = world();
  const rows = parseCsv("Name,Date,Net Pay\nDevon Carter,2026-12-04,100\n");
  const r = analyzeTable(rows, { businessId: w.bean.id, earnings: w.earnings });
  assert.equal(r.rows[0].status, "error");
  assert.match(r.rows[0].messages[0], /isn't a worker at this business/);
});

test("sheet: overnight shifts, and messy-but-valid numbers", () => {
  const w = world();
  const rows = parseCsv('Name,Date,Clock In,Clock Out,Rate,Gross Pay,Net Pay\nLuis Ortega,12/04/2026,10:00 PM,6:00 AM,"$19.50","$156.00",$140.00\n');
  const r = analyzeTable(rows, { businessId: w.bean.id, earnings: w.earnings });
  assert.equal(r.rows[0].hours, "8");
  assert.equal(r.rows[0].status, "warning");
  assert.match(r.rows[0].messages[0], /past midnight/);
});

// ---- Ingesting ----

test("ingest: importing the same sheet twice never pays twice", async () => {
  const w = world();
  const file = readFileSync("examples/timesheet-clean.csv");
  const a = await analyzeFile(file, "t.csv", { businessId: w.bean.id, earnings: w.earnings });
  const first = w.earnings.ingest(w.bean.id, "spreadsheet", a.items, "rosa@bean.example", "t.csv");
  assert.equal(first.added, 4);
  const again = w.earnings.ingest(w.bean.id, "spreadsheet", a.items, "rosa@bean.example", "t.csv");
  assert.deepEqual([again.added, again.unchanged], [0, 4]);
  assert.equal(w.earnings.list({ businessId: w.bean.id }).length, 4);
});

test("ingest: a corrected row updates the shift instead of adding another", async () => {
  const w = world();
  const v1 = analyzeTable(parseCsv("Name,Date,Hours,Rate,Net Pay\nMaya Johnson,2026-12-04,5,22,100.00\n"), { businessId: w.bean.id, earnings: w.earnings });
  w.earnings.ingest(w.bean.id, "spreadsheet", v1.items, "rosa", "v1");
  const v2 = analyzeTable(parseCsv("Name,Date,Hours,Rate,Net Pay\nMaya Johnson,2026-12-04,6,22,120.00\n"), { businessId: w.bean.id, earnings: w.earnings });
  const s = w.earnings.ingest(w.bean.id, "spreadsheet", v2.items, "rosa", "v2");
  assert.equal(s.updated, 1);
  const all = w.earnings.list({ workerId: w.maya.id });
  assert.equal(all.length, 1);
  assert.equal(formatUsd(all[0].amount), "$120.00");
  const h = w.earnings.history(all[0].id);
  assert.deepEqual(h.map((e) => e.action), ["approved", "changed"]);
  assert.equal(h[1].detail.before.amount_raw, "100000000");
});

test("ingest: shifts already requested or paid are locked", () => {
  const w = world();
  const shift = (amount: string): IncomingEarning => ({ sourceRef: "sq-1", worker: { email: "maya@example.com" }, workDate: "2026-12-04", amount: M(amount) });
  const { outcomes } = w.earnings.ingest(w.bean.id, "square", [shift("100")], "sync", "square");
  w.earnings.db.prepare("UPDATE earnings SET status = 'paid' WHERE id = ?").run((outcomes[0] as any).earningId);
  const s = w.earnings.ingest(w.bean.id, "square", [shift("150")], "sync", "square");
  assert.equal(s.conflicts, 1);
  assert.equal(formatUsd(w.earnings.list({ workerId: w.maya.id })[0].amount), "$100.00");
  const c = w.earnings.ingest(w.bean.id, "square", [{ ...shift("100"), cancelled: true }], "sync", "square");
  assert.equal(c.conflicts, 1, "a paid shift can't be cancelled either");
});

test("ingest: cancelling, safety limits and bad input", () => {
  const w = world();
  const base = { worker: { email: "luis@example.com" }, workDate: "2026-12-04" };
  const s = w.earnings.ingest(w.bean.id, "api", [
    { ...base, sourceRef: "a", amount: M("80") },
    { ...base, sourceRef: "b", amount: M("2500") },
    { ...base, sourceRef: "c", amount: M("0") },
    { ...base, sourceRef: "d", amount: 12_345n },
    { ...base, sourceRef: "a", amount: M("80") },
    { sourceRef: "e", worker: { email: "devon@example.com" }, workDate: "2026-12-04", amount: M("50") },
  ], "api", "batch");
  assert.equal(s.added, 1);
  const reasons = s.outcomes.filter((o) => o.result === "rejected").map((o) => (o as any).reason);
  assert.match(reasons[0], /over the \$2,000\.00 per-shift safety limit/);
  assert.match(reasons[1], /more than \$0/);
  assert.match(reasons[2], /fractions of a cent/);
  assert.match(reasons[3], /appears twice/);
  assert.match(reasons[4], /no worker with email devon@example.com at this business/);
  const c = w.earnings.ingest(w.bean.id, "api", [{ ...base, sourceRef: "a", amount: M("80"), cancelled: true }], "api", "cancel");
  assert.equal(c.cancelled, 1);
  assert.equal(w.earnings.list({ status: "available" }).length, 0);
});

test("ingest: outside systems can be linked by their own employee ids", () => {
  const w = world();
  w.earnings.linkWorker(w.bean.id, "square", "TM_abc123", w.priya.id);
  const s = w.earnings.ingest(w.bean.id, "square", [{ sourceRef: "s1", worker: { externalId: "TM_abc123" }, workDate: "2026-12-04", amount: M("90") }], "sync", "square");
  assert.equal(s.added, 1);
  assert.throws(() => w.earnings.linkWorker(w.bean.id, "square", "TM_x", w.devon.id), /isn't a worker at this business/);
});

test("api keys: shown once, stored hashed, revocable", () => {
  const w = world();
  const key = w.earnings.createApiKey(w.bean.id, "Zapier");
  assert.match(key, /^mk_/);
  assert.equal(w.earnings.businessForApiKey(key), w.bean.id);
  assert.ok(!JSON.stringify(w.earnings.db.prepare("SELECT * FROM api_keys").all()).includes(key));
  assert.equal(w.earnings.businessForApiKey("mk_wrong"), undefined);
  w.earnings.revokeApiKeys(w.bean.id);
  assert.equal(w.earnings.businessForApiKey(key), undefined);
});
