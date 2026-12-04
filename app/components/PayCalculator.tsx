"use client";

import { useState } from "react";
import { money, useCountUp } from "./useCountUp";

const WAGES = [15, 18, 22, 28];
const HOURS = [4, 6, 8, 10];
const SHIFTS = [3, 4, 5];

function Choice<T extends number>({
  label,
  options,
  value,
  onChange,
  format,
}: {
  label: string;
  options: T[];
  value: T;
  onChange: (v: T) => void;
  format: (v: T) => string;
}) {
  return (
    <div className="choice">
      <span className="choice-label">{label}</span>
      <div className="segmented" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button
            key={o}
            type="button"
            role="radio"
            aria-checked={o === value}
            className={o === value ? "on" : ""}
            onClick={() => onChange(o)}
          >
            {format(o)}
          </button>
        ))}
      </div>
    </div>
  );
}

export default function PayCalculator() {
  const [wage, setWage] = useState(18);
  const [hours, setHours] = useState(8);
  const [shifts, setShifts] = useState(5);

  const today = wage * hours;
  const shown = useCountUp(today);
  const paydays = shifts * 2;

  return (
    <div className="calc card">
      <div className="calc-inputs">
        <Choice label="Your hourly pay" options={WAGES} value={wage} onChange={setWage} format={(v) => `$${v}`} />
        <Choice label="Hours in your shift" options={HOURS} value={hours} onChange={setHours} format={(v) => `${v} hrs`} />
        <Choice label="Shifts per week" options={SHIFTS} value={shifts} onChange={setShifts} format={(v) => `${v}`} />
      </div>

      <div className="calc-result" aria-live="polite">
        <span className="label">In your pocket tonight</span>
        <span className="big">{money(shown)}</span>
        <span className="sub">before taxes and deductions</span>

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
          That&apos;s <strong>{paydays} paydays</strong> every two weeks instead of one.
        </p>
      </div>
    </div>
  );
}
