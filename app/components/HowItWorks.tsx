"use client";

import { useEffect, useState } from "react";
import { prefersReducedMotion } from "./useCountUp";

const ICONS = [
  <svg key="clock" viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>,
  <svg key="check" viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>,
  <svg key="dollar" viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 3v18M16.5 7.5c-.8-1.3-2.4-2-4.5-2-2.6 0-4.5 1.3-4.5 3.2 0 4.4 9.3 2.4 9.3 6.8 0 2-2 3.3-4.8 3.3-2.3 0-4-.8-4.8-2.3" /></svg>,
];

const STEPS = [
  { title: "You work your shift", body: "Clock in and do your job like you always do. Nothing changes about how you work." },
  { title: "Your manager approves your hours", body: "The same approval your company already uses. Once it's in, your pay is unlocked." },
  { title: "You get paid that day", body: "Your wages for those hours arrive in stablecoins the same day, not two weeks later." },
];

export default function HowItWorks() {
  const [active, setActive] = useState(0);
  const [auto, setAuto] = useState(true);

  useEffect(() => {
    if (!auto || prefersReducedMotion()) return;
    const t = setInterval(() => setActive((a) => (a + 1) % STEPS.length), 3200);
    return () => clearInterval(t);
  }, [auto]);

  const pick = (i: number) => {
    setAuto(false);
    setActive(i);
  };

  return (
    <div className="stepper">
      <div className="stepper-tabs" role="tablist" aria-label="How Morcoin works">
        <div className="stepper-progress" aria-hidden>
          <div style={{ width: `${(active / (STEPS.length - 1)) * 100}%` }} />
        </div>
        {STEPS.map((s, i) => (
          <button
            key={s.title}
            type="button"
            role="tab"
            id={`step-tab-${i}`}
            aria-selected={i === active}
            aria-controls="step-panel"
            className={i === active ? "on" : i < active ? "done" : ""}
            onClick={() => pick(i)}
          >
            <span className="num">{i + 1}</span>
            <span className="name">{s.title}</span>
          </button>
        ))}
      </div>
      <div className="stepper-panel card" role="tabpanel" id="step-panel" aria-labelledby={`step-tab-${active}`} key={active}>
        <span className="stepper-icon" aria-hidden>{ICONS[active]}</span>
        <div>
          <h3>{STEPS[active].title}</h3>
          <p>{STEPS[active].body}</p>
        </div>
      </div>
    </div>
  );
}
