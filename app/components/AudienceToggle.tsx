"use client";

import { useState } from "react";

const CONTENT = {
  workers: {
    tab: "I'm a worker",
    points: [
      ["Paid the day you work", "Once your hours are approved, your wages arrive that same day."],
      ["Digital dollars", "Stablecoins are each worth $1, so your pay holds its value."],
      ["No more waiting", "Stop stretching your money to make it to the next payday."],
    ],
  },
  business: {
    tab: "I run a business",
    points: [
      ["A benefit people want", "Same-day pay helps you hire faster and keep good people longer."],
      ["Built on what you do already", "Pay runs off the hours your managers already approve."],
      ["We handle the crypto", "Morcoin takes care of the stablecoin side, so you don't have to."],
    ],
  },
} as const;

type Key = keyof typeof CONTENT;

export default function AudienceToggle() {
  const [who, setWho] = useState<Key>("workers");

  return (
    <div className="audience">
      <div className="toggle" role="tablist" aria-label="Who is this for">
        <span className={`toggle-pill ${who === "business" ? "right" : ""}`} aria-hidden />
        {(Object.keys(CONTENT) as Key[]).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={who === k}
            className={who === k ? "on" : ""}
            onClick={() => setWho(k)}
          >
            {CONTENT[k].tab}
          </button>
        ))}
      </div>
      <div className="audience-grid" role="tabpanel" key={who}>
        {CONTENT[who].points.map(([title, body], i) => (
          <div className="audience-card card" key={title} style={{ animationDelay: `${i * 80}ms` }}>
            <h3>{title}</h3>
            <p>{body}</p>
          </div>
        ))}
      </div>
      {who === "business" && (
        <a className="button ghost talk" href="/contact" key="talk">
          Talk to our team <span aria-hidden>→</span>
        </a>
      )}
    </div>
  );
}
