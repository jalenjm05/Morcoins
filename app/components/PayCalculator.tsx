"use client";

import { useState } from "react";
import { money, useCountUp } from "./useCountUp";

// Steps are multiples of $0.50 and 0.5 hours, so every total lands on an exact cent.
const WAGE = { min: 8, max: 50, step: 0.5, ticks: [10, 20, 30, 40, 50] };
const HOURS = { min: 1, max: 12, step: 0.5, ticks: [1, 2, 4, 6, 8, 10, 12] };
const SHIFTS = { min: 1, max: 7, step: 1, ticks: [1, 2, 3, 4, 5, 6, 7] };

const fmtWage = (v: number) => `$${v.toFixed(2)}`;
const fmtHours = (v: number) => `${v % 1 ? v.toFixed(1) : v} ${v === 1 ? "hr" : "hrs"}`;
const fmtShifts = (v: number) => `${v} ${v === 1 ? "shift" : "shifts"}`;

function Slider({
  label,
  range,
  value,
  onChange,
  display,
  spoken,
  tick,
}: {
  label: string;
  range: { min: number; max: number; step: number; ticks: number[] };
  value: number;
  onChange: (v: number) => void;
  display: string;
  spoken: string;
  tick: (v: number) => string;
}) {
  const { min, max, step, ticks } = range;
  const pos = (v: number) => (v - min) / (max - min);
  const id = label.toLowerCase().replace(/\W+/g, "-");

  return (
    <div className="slider">
      <div className="slider-top">
        <label htmlFor={id} className="choice-label">{label}</label>
        <output htmlFor={id} className="slider-value" key={display}>{display}</output>
      </div>
      <div className="range-wrap" style={{ "--p": pos(value) } as React.CSSProperties}>
        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-valuetext={spoken}
          onChange={(e) => onChange(Number(e.target.value))}
        />
        <div className="ticks" aria-hidden>
          {ticks.map((t) => (
            <span key={t} className={t <= value ? "passed" : ""} style={{ "--t": pos(t) } as React.CSSProperties}>
              <i />
              {tick(t)}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function PayCalculator() {
  const [wage, setWage] = useState(18);
  const [hours, setHours] = useState(8);
  const [shifts, setShifts] = useState(5);

  const perShift = wage * hours;
  const perWeek = perShift * shifts;
  const shownShift = useCountUp(perShift, 280);
  const shownWeek = useCountUp(perWeek, 280);
  const paydays = shifts * 2;

  return (
    <div className="calc card">
      <div className="calc-inputs">
        <Slider
          label="Your hourly pay"
          range={WAGE}
          value={wage}
          onChange={setWage}
          display={`${fmtWage(wage)}/hr`}
          spoken={`${fmtWage(wage)} per hour`}
          tick={(t) => `$${t}`}
        />
        <Slider
          label="Hours in your shift"
          range={HOURS}
          value={hours}
          onChange={setHours}
          display={fmtHours(hours)}
          spoken={fmtHours(hours).replace("hrs", "hours").replace("hr", "hour")}
          tick={(t) => `${t}`}
        />
        <Slider
          label="Shifts per week"
          range={SHIFTS}
          value={shifts}
          onChange={setShifts}
          display={fmtShifts(shifts)}
          spoken={fmtShifts(shifts)}
          tick={(t) => `${t}`}
        />
      </div>

      <div className="calc-result" aria-live="polite">
        <span className="label">
          Estimated pay for one shift <span className="est-tag">Estimate</span>
        </span>
        <span className="big" data-value={perShift.toFixed(2)}>{money(shownShift)}</span>
        <span className="sub">
          {fmtWage(wage)} × {fmtHours(hours)}, before taxes and deductions
        </span>

        <div className="week">
          <span>Estimated weekly pay</span>
          <strong data-value={perWeek.toFixed(2)}>{money(shownWeek)}</strong>
          <small>
            {fmtShifts(shifts)} × {money(perShift)} per shift, before taxes and deductions
          </small>
        </div>

        <div className="race">
          <div className="lane">
            <span>With Morcoin</span>
            <div className="track"><div className="bar fast" /></div>
            <em>Same day</em>
          </div>
          <div className="lane">
            <span>Typical payroll</span>
            <div className="track"><div className="bar slow" /></div>
            <em>Up to 14 days</em>
          </div>
        </div>

        <p className="paydays" key={paydays}>
          That could mean <strong>{paydays} {paydays === 1 ? "payday" : "paydays"}</strong> every two weeks
          instead of one.
        </p>
      </div>

      <p className="disclaimer" role="note">
        <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden><circle cx="10" cy="10" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="M10 9v5M10 6.2v.1" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
        <span>
          <strong>Estimates only, not a guarantee.</strong> These figures are for illustration and
          are not a promise of any pay amount or payment timing. Your actual pay depends on your
          employer, your pay rate, the hours your employer approves, taxes, deductions and any
          applicable fees. Same-day pay is only available through employers that offer Morcoin.
        </span>
      </p>
    </div>
  );
}
