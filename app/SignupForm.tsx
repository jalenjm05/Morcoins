"use client";

import { useState } from "react";
import { useCountUp } from "./components/useCountUp";
import { HONEYPOT } from "@/lib/contact";

function Celebration() {
  return (
    <div className="burst" aria-hidden>
      {Array.from({ length: 14 }, (_, i) => (
        <span key={i} style={{ "--a": `${(360 / 14) * i}deg`, "--d": `${70 + (i % 3) * 30}px` } as React.CSSProperties} />
      ))}
    </div>
  );
}

function Position({ n }: { n: number }) {
  return <>{Math.round(useCountUp(n, 900))}</>;
}

type Result =
  | { status: "joined"; companyName: string; companySlug: string; position?: number; companyTotal?: number }
  | { status: "duplicate" };

export default function SignupForm({ initialCompany }: { initialCompany: string }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [copied, setCopied] = useState(false);
  const [shake, setShake] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const form = new FormData(e.currentTarget);
    setSending(true);
    try {
      const res = await fetch("/api/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: form.get("email"),
          company: form.get("company"),
          [HONEYPOT]: form.get(HONEYPOT),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.status) {
        setError(data?.error ?? "We couldn't save your signup just now. Please try again in a few minutes.");
        setShake(true);
        return;
      }
      setResult(data as Result);
    } catch {
      setError("Couldn't reach us. Check your connection and try again.");
      setShake(true);
    } finally {
      setSending(false);
    }
  }

  if (result?.status === "duplicate") {
    return (
      <div className="card success pop">
        <h3>You&apos;re already on the list.</h3>
        <p>That email has already joined a waitlist. We&apos;ll be in touch.</p>
      </div>
    );
  }

  if (result?.status === "joined") {
    const link = `${window.location.origin}/waitlist/${result.companySlug}`;
    const { position, companyTotal } = result;
    const others = companyTotal === undefined ? null : companyTotal - 1;
    return (
      <div className="card success pop">
        <Celebration />
        <p className="eyebrow">You&apos;re in</p>
        <h3>
          {position === undefined ? (
            <>You&apos;re on the <span className="accent">{result.companyName}</span> waitlist.</>
          ) : (
            <>You&apos;re #<Position n={position} /> on the <span className="accent">{result.companyName}</span> waitlist.</>
          )}
        </h3>
        <p>
          {others === null
            ? "Share the link with coworkers to move your company up the list."
            : others === 0
              ? "You're the first from your company. Share the link with coworkers to move your company up the list."
              : `${others} ${others === 1 ? "coworker has" : "coworkers have"} joined too. Keep it going.`}
        </p>
        <div className="share">
          <code>{link}</code>
          <button
            type="button"
            className="button small"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(link);
                setCopied(true);
              } catch {
                /* clipboard blocked; link is visible to copy by hand */
              }
            }}
          >
            {copied ? "Copied" : "Copy link"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      className={`card form ${shake ? "shake" : ""}`}
      onSubmit={onSubmit}
      onAnimationEnd={(e) => e.target === e.currentTarget && setShake(false)}
    >
      <div className="row">
        <label className="field">
          <span>Email</span>
          <input name="email" type="email" required autoComplete="email" placeholder="you@example.com" />
        </label>
        <label className="field">
          <span>Company you work for</span>
          <input
            name="company"
            required
            maxLength={100}
            defaultValue={initialCompany}
            autoComplete="organization"
            placeholder="e.g. Acme Coffee"
          />
        </label>
      </div>

      {/* Honeypot for bots: hidden from people and screen readers. */}
      <input name={HONEYPOT} tabIndex={-1} autoComplete="off" className="hp" aria-hidden />

      {error && <p className="error" role="alert">{error}</p>}
      <button className={`button glow ${sending ? "loading" : ""}`} disabled={sending}>
        {sending ? <span className="spinner" aria-label="Joining" /> : "Join the waitlist"}
      </button>
      <p className="fine">That&apos;s it. We&apos;ll only email you about Morcoin.</p>
    </form>
  );
}
