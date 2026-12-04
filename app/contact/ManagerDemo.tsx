"use client";

import { useRef, useState } from "react";
import { money, useCountUp } from "../components/useCountUp";

type Status = "pending" | "approving" | "paid";

const WORKERS = [
  { name: "Maya", role: "Barista", hours: 8, rate: 18, hue: 228 },
  { name: "Jordan", role: "Line cook", hours: 6.5, rate: 20, hue: 160 },
  { name: "Sam", role: "Cashier", hours: 7, rate: 16, hue: 280 },
];

/** "You're the manager": approve sample timesheets and watch each worker get paid same day. */
export default function ManagerDemo() {
  const [status, setStatus] = useState<Status[]>(WORKERS.map(() => "pending"));
  const [bump, setBump] = useState(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const paidTotal = WORKERS.reduce((sum, w, i) => (status[i] === "paid" ? sum + w.hours * w.rate : sum), 0);
  const shownTotal = useCountUp(paidTotal, 800);
  const paidCount = status.filter((s) => s === "paid").length;
  const allPaid = paidCount === WORKERS.length;
  const anyPending = status.includes("pending");

  const approve = (i: number, delay = 0) => {
    setStatus((s) => s.map((v, j) => (j === i && v === "pending" ? "approving" : v)));
    timers.current.push(
      setTimeout(() => {
        setStatus((s) => s.map((v, j) => (j === i ? "paid" : v)));
        setBump((b) => b + 1);
      }, 750 + delay),
    );
  };

  const approveAll = () => status.forEach((s, i) => s === "pending" && approve(i, i * 350));

  const reset = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    setStatus(WORKERS.map(() => "pending"));
  };

  return (
    <div className="demo card">
      <div className="demo-head">
        <div>
          <strong>Today&apos;s timesheets</strong>
          <small>Try it: you&apos;re the manager</small>
        </div>
        <span className="demo-tag">Demo</span>
      </div>

      <ul className="demo-list">
        {WORKERS.map((w, i) => {
          const s = status[i];
          const pay = w.hours * w.rate;
          return (
            <li key={w.name} className={`demo-row ${s}`}>
              <span className="avatar" style={{ "--h": w.hue } as React.CSSProperties} aria-hidden>
                {w.name[0]}
              </span>
              <span className="who">
                <strong>{w.name}</strong>
                <small>{w.role}</small>
                <small>
                  {w.hours} hrs · ${w.rate}/hr
                </small>
              </span>
              {s === "paid" ? (
                <span className="paid-pill" aria-live="polite">
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
                  <span className="paid-word">Paid </span>
                  {money(pay)}
                </span>
              ) : (
                <button
                  type="button"
                  className="approve"
                  disabled={s === "approving"}
                  onClick={() => approve(i)}
                  aria-label={`Approve ${w.name}'s ${w.hours} hours`}
                >
                  {s === "approving" ? <span className="spinner small" aria-hidden /> : "Approve"}
                </button>
              )}
            </li>
          );
        })}
      </ul>

      <div className="demo-foot">
        <div className={`demo-total ${bump ? "bump" : ""}`} key={bump}>
          <small>Paid out today, in stablecoins</small>
          <strong>{money(shownTotal)}</strong>
        </div>
        {allPaid ? (
          <button type="button" className="button ghost small" onClick={reset}>Reset demo</button>
        ) : (
          <button type="button" className="button small" onClick={approveAll} disabled={!anyPending}>Approve all</button>
        )}
      </div>
      <p className={`demo-done ${allPaid ? "show" : ""}`} aria-live="polite">
        {allPaid ? "Everyone got paid the same day they worked. No waiting for payday." : " "}
      </p>
    </div>
  );
}
