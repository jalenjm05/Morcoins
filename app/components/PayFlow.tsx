"use client";

import { useEffect, useState } from "react";
import { money, prefersReducedMotion, useCountUp } from "./useCountUp";

const STAGES = [
  { title: "Shift complete", detail: "8.0 hours · ends 5:00 PM" },
  { title: "Hours approved", detail: "Approved by your manager" },
  { title: "You got paid", detail: "In stablecoins · today" },
];
const PAY = 144;

/** Hero card that loops through a worker's day: shift → approval → paid. */
export default function PayFlow() {
  const [stage, setStage] = useState(-1);

  useEffect(() => {
    if (prefersReducedMotion()) {
      setStage(2);
      return;
    }
    let i = -1;
    const timings = [700, 1500, 1500, 3200]; // pause on "paid" before looping
    let timer: ReturnType<typeof setTimeout>;
    const step = () => {
      i = i >= 2 ? -1 : i + 1;
      setStage(i);
      timer = setTimeout(step, timings[i + 1]);
    };
    timer = setTimeout(step, 500);
    return () => clearTimeout(timer);
  }, []);

  const amount = useCountUp(stage >= 2 ? PAY : 0, 900);

  return (
    <div className="payflow" aria-label="Example: a worker finishes an 8 hour shift, their manager approves the hours, and they are paid $144 in stablecoins the same day.">
      <div className="payflow-head">
        <span className="payflow-brand"><span className="brand-dot" aria-hidden /> Morcoin</span>
        <span className="payflow-day">Today</span>
      </div>

      <div className={`payflow-balance ${stage >= 2 ? "is-paid" : ""}`} aria-hidden>
        <span className="label">Today&apos;s pay</span>
        <span className="amount">{money(amount)}</span>
      </div>

      <ol className="payflow-steps" aria-hidden>
        {STAGES.map((s, i) => (
          <li key={s.title} className={i < stage || (i === 2 && stage === 2) ? "done" : i === stage ? "active" : ""}>
            <span className="tick">
              <svg viewBox="0 0 16 16" width="12" height="12"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </span>
            <span className="text">
              <strong>{s.title}</strong>
              <small>{s.detail}</small>
            </span>
          </li>
        ))}
      </ol>
      <p className="payflow-note">Example only</p>
    </div>
  );
}
