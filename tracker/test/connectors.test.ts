import { test } from "node:test";
import assert from "node:assert/strict";
import { translate, CONNECTORS } from "../src/connectors.ts";

const card = (over: Record<string, unknown> = {}) => ({
  id: "TC1", team_member_id: "TM_1", status: "CLOSED",
  start_at: "2026-12-04T22:00:00-05:00", end_at: "2026-12-05T06:00:00-05:00",
  wage: { hourly_rate: { amount: 2000, currency: "USD" } }, ...over,
});

test("square: overnight shift, paid breaks count, unpaid don't, half-cent rounds up", () => {
  const r = translate("square", { timecards: [
    card(),
    card({ id: "TC2", breaks: [{ start_at: "2026-12-05T01:00:00-05:00", end_at: "2026-12-05T01:15:00-05:00", is_paid: true }] }),
    card({ id: "TC3", end_at: "2026-12-04T22:00:01-05:00", wage: { hourly_rate: { amount: 1801, currency: "USD" } } }),
  ] });
  assert.deepEqual(r.items.map((i) => [i.sourceRef, i.workDate, i.amount]), [
    ["square:TC1", "2026-12-04", 160_000_000n],
    ["square:TC2", "2026-12-04", 160_000_000n],
    ["square:TC3", "2026-12-04", 10_000n], // 1 s × $18.01/h = 0.5 cents -> 1 cent
  ]);
});

test("square: refuses what it can't read exactly", () => {
  const r = translate("square", { timecards: [
    card({ status: "OPEN" }),
    card({ id: "TC2", wage: {} }),
    card({ id: "TC3", wage: { hourly_rate: { amount: 2000, currency: "CAD" } } }),
    card({ id: "TC4", breaks: [{ start_at: "2026-12-05T01:00:00-05:00", is_paid: false }] }),
  ] });
  assert.equal(r.items.length, 0);
  assert.deepEqual(r.skipped.map((s) => s.reason.slice(0, 20)), ["Still clocked in; it", "No hourly wage on th", "Wage is in CAD, not ", "A break has no valid"]);
});

test("square: single webhook objects work too", () => {
  const r = translate("square", { type: "labor.timecard.updated", data: { object: { timecard: card() } } });
  assert.equal(r.items.length, 1);
});

test("morcoin format: exact decimals and clear errors", () => {
  const r = translate("morcoin", { shifts: [
    { id: "a", worker: { employeeId: "E1" }, date: "2026-12-04", amount: 0.1 },
    { worker: { email: "x@y.com" }, date: "2026-12-04", amount: "1" },
    { id: "c", worker: {}, date: "2026-12-04", amount: "1" },
    { id: "d", worker: { name: "Maya" }, date: "yesterday", amount: "1" },
  ] });
  assert.equal(r.items[0].amount, 100_000n);
  assert.equal(r.items[0].worker.externalId, "E1");
  assert.equal(r.skipped.length, 3);
  assert.throws(() => translate("morcoin", { nope: 1 }), /shifts/);
  assert.throws(() => translate("toast", {}), /isn't connected yet/);
  assert.ok(CONNECTORS.filter((c) => c.status === "ready").every((c) => c.id === "spreadsheet" || c.translate));
});
