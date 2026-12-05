"use client";

import { useEffect, useRef, useState } from "react";
import { HONEYPOT, LIMITS, TOPICS, classifyContact } from "@/lib/contact";

const STEPS = ["Business", "Contact", "Inquiry", "Review"] as const;
const FIELD_STEP: Record<string, number> = { business: 0, contact: 1, message: 2 };

function Burst() {
  return (
    <div className="burst" aria-hidden>
      {Array.from({ length: 16 }, (_, i) => (
        <span key={i} style={{ "--a": `${(360 / 16) * i}deg`, "--d": `${80 + (i % 4) * 25}px` } as React.CSSProperties} />
      ))}
    </div>
  );
}

export default function ContactForm() {
  const [step, setStep] = useState(0);
  const [maxStep, setMaxStep] = useState(0);
  const [dir, setDir] = useState<"fwd" | "back">("fwd");
  const [business, setBusiness] = useState("");
  const [contact, setContact] = useState("");
  const [topic, setTopic] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [shake, setShake] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);

  const fieldRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const honeypot = useRef<HTMLInputElement>(null);
  const navigated = useRef(false);

  const name = business.trim().replace(/\s+/g, " ");
  const parsed = classifyContact(contact);
  const topicInfo = TOPICS.find((t) => t.value === topic);

  // Move focus to the new question, but never on first load (it would pop the phone keyboard).
  useEffect(() => {
    if (navigated.current) fieldRef.current?.focus({ preventScroll: true });
  }, [step]);

  const stepError = (s: number): string | null => {
    if (s === 0 && !name) return "Please enter your business name.";
    if (s === 1 && !parsed) return "Enter a valid email address or phone number.";
    if (s === 2 && message.trim().length < LIMITS.messageMin) return "Tell us a little more about what you need.";
    return null;
  };

  const fail = (msg: string) => {
    setError(msg);
    setShake(true);
  };

  const goTo = (to: number) => {
    navigated.current = true;
    setError(null);
    setDir(to > step ? "fwd" : "back");
    setStep(to);
    setMaxStep((m) => Math.max(m, to));
  };

  const next = () => {
    const e = stepError(step);
    if (e) return fail(e);
    goTo(step + 1);
  };

  async function send() {
    for (let s = 0; s < 3; s++) {
      const e = stepError(s);
      if (e) {
        goTo(s);
        return fail(e);
      }
    }
    setSending(true);
    setError(null);
    try {
      const res = await fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ business, contact, topic, message, [HONEYPOT]: honeypot.current?.value ?? "" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const s = FIELD_STEP[data.field as string];
        if (s !== undefined) goTo(s);
        return fail(data.error ?? "Something went wrong. Please try again.");
      }
      setSent(true);
    } catch {
      fail("Couldn't reach us. Check your connection and try again.");
    } finally {
      setSending(false);
    }
  }

  if (sent) {
    return (
      <div className="card success pop contact-sent">
        <Burst />
        <div className="check-circle" aria-hidden>
          <svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
        </div>
        <h3>Thanks, {name}. We got it.</h3>
        <p>
          We&apos;ll reach out at <strong>{parsed?.display}</strong> soon.
        </p>
        <a className="button ghost" href="/">Back to home</a>
      </div>
    );
  }

  const remaining = LIMITS.messageMax - message.length;

  return (
    <form
      className={`card wizard ${shake ? "shake" : ""}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (step < 3) next();
        else send();
      }}
      onAnimationEnd={(e) => e.target === e.currentTarget && setShake(false)}
      noValidate
      aria-label="Contact Morcoin"
    >
      <ol className="wiz-progress" aria-label={`Step ${step + 1} of ${STEPS.length}`}>
        {STEPS.map((label, i) => (
          <li key={label}>
            <button
              type="button"
              className={i === step ? "on" : i <= maxStep ? "done" : ""}
              disabled={i > maxStep || i === step}
              aria-current={i === step ? "step" : undefined}
              onClick={() => goTo(i)}
            >
              <span className="seg"><span /></span>
              <span className="lbl">{label}</span>
            </button>
          </li>
        ))}
      </ol>

      <div className={`wiz-step ${dir}`} key={step}>
        {step === 0 && (
          <label className="field">
            <span className="wiz-q">First, what&apos;s your business called?</span>
            <input
              ref={fieldRef}
              className="big"
              value={business}
              maxLength={LIMITS.business}
              autoComplete="organization"
              placeholder="e.g. Acme Coffee"
              aria-invalid={!!error}
              onChange={(e) => setBusiness(e.target.value)}
            />
          </label>
        )}

        {step === 1 && (
          <label className="field">
            <span className="wiz-q">
              Great. How should we reach you at <span className="accent">{name}</span>?
            </span>
            <div className={`input-wrap ${parsed ? "valid" : ""}`}>
              <input
                ref={fieldRef}
                className="big"
                value={contact}
                inputMode="email"
                autoComplete="email"
                placeholder="Email or phone number"
                aria-invalid={!!error}
                onChange={(e) => setContact(e.target.value)}
              />
              {parsed && (
                <span className="kind-badge" key={parsed.kind}>
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
                  {parsed.kind === "email" ? "Email" : "Phone"}
                </span>
              )}
            </div>
            <small className="muted">A work email or phone number, like you@business.com or (555) 123-4567.</small>
          </label>
        )}

        {step === 2 && (
          <div className="field">
            <span className="wiz-q">What can we help with?</span>
            <div className="topics" role="radiogroup" aria-label="Topic (optional)">
              {TOPICS.map((t, i) => (
                <button
                  key={t.value}
                  type="button"
                  role="radio"
                  aria-checked={topic === t.value}
                  className={`topic ${topic === t.value ? "on" : ""}`}
                  style={{ animationDelay: `${i * 50}ms` }}
                  onClick={() => setTopic(topic === t.value ? null : t.value)}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <textarea
              ref={fieldRef}
              value={message}
              rows={5}
              maxLength={LIMITS.messageMax}
              placeholder={topicInfo?.prompt ?? "Tell us about your team and what you're looking for."}
              aria-label="Your message"
              aria-invalid={!!error}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  next();
                }
              }}
            />
            <div className="meter" aria-hidden>
              <span style={{ width: `${Math.min(100, (message.trim().length / LIMITS.messageMin) * 100)}%` }} />
            </div>
            {remaining < 500 && <small className="muted">{remaining} characters left</small>}
          </div>
        )}

        {step === 3 && (
          <div className="field">
            <span className="wiz-q">Look good?</span>
            <dl className="review">
              <div>
                <dt>Business</dt>
                <dd>{name}</dd>
                <button type="button" onClick={() => goTo(0)}>Edit</button>
              </div>
              <div>
                <dt>{parsed?.kind === "phone" ? "Phone" : "Email"}</dt>
                <dd>{parsed?.display}</dd>
                <button type="button" onClick={() => goTo(1)}>Edit</button>
              </div>
              {topicInfo && (
                <div>
                  <dt>Topic</dt>
                  <dd>{topicInfo.label}</dd>
                  <button type="button" onClick={() => goTo(2)}>Edit</button>
                </div>
              )}
              <div>
                <dt>Message</dt>
                <dd className="msg">{message.trim()}</dd>
                <button type="button" onClick={() => goTo(2)}>Edit</button>
              </div>
            </dl>
          </div>
        )}
      </div>

      {error && <p className="field-error" role="alert" key={error}>{error}</p>}

      {/* Honeypot for bots: hidden from people and screen readers. */}
      <input ref={honeypot} name={HONEYPOT} tabIndex={-1} autoComplete="off" className="hp" aria-hidden />

      <div className="wiz-nav">
        {step > 0 ? (
          <button type="button" className="button ghost" onClick={() => goTo(step - 1)}>Back</button>
        ) : (
          <span />
        )}
        <button className="button glow" disabled={sending}>
          {step < 3 ? (
            <>Continue <span aria-hidden className="arrow">→</span></>
          ) : sending ? (
            <span className="spinner" aria-label="Sending" />
          ) : (
            "Send message"
          )}
        </button>
      </div>
      <p className="fine wiz-hint">
        {step < 2 ? "Press Enter ↵ to continue" : step === 2 ? "Press ⌘/Ctrl + Enter to continue" : "We only use these details to get back to you."}
      </p>
    </form>
  );
}
