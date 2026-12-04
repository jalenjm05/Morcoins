"use client";

import { useState } from "react";
import { LIMITS, classifyContact } from "@/lib/contact";

type Field = "business" | "contact" | "message";

export default function ContactForm() {
  const [business, setBusiness] = useState("");
  const [contact, setContact] = useState("");
  const [message, setMessage] = useState("");
  const [touched, setTouched] = useState<Record<Field, boolean>>({ business: false, contact: false, message: false });
  const [serverError, setServerError] = useState<{ field?: Field; error: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [shake, setShake] = useState(false);

  const parsed = classifyContact(contact);
  const errors: Partial<Record<Field, string>> = {};
  if (!business.trim()) errors.business = "Please enter your business name.";
  if (!parsed) errors.contact = "Enter a valid email address or phone number.";
  if (message.trim().length < LIMITS.messageMin) errors.message = "Tell us a little more about what you need.";

  const show = (f: Field) => (touched[f] ? errors[f] : undefined) ?? (serverError?.field === f ? serverError.error : undefined);
  const touch = (f: Field) => setTouched((t) => ({ ...t, [f]: true }));

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setServerError(null);
    setTouched({ business: true, contact: true, message: true });
    if (Object.keys(errors).length) {
      setShake(true);
      return;
    }
    setSending(true);
    try {
      const res = await fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          business,
          contact,
          message,
          website: new FormData(e.currentTarget).get("website"),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setServerError({ field: data.field, error: data.error ?? "Something went wrong. Please try again." });
        setShake(true);
        return;
      }
      setSent(true);
    } catch {
      setServerError({ error: "Couldn't reach us. Check your connection and try again." });
      setShake(true);
    } finally {
      setSending(false);
    }
  }

  if (sent) {
    return (
      <div className="card success pop contact-sent">
        <div className="check-circle" aria-hidden>
          <svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
        </div>
        <h3>Thanks, we got it.</h3>
        <p>
          We&apos;ll reach out to {business.trim()} at <strong>{parsed?.display}</strong> soon.
        </p>
        <a className="button ghost" href="/">Back to home</a>
      </div>
    );
  }

  const contactErr = show("contact");
  const remaining = LIMITS.messageMax - message.length;

  return (
    <form
      className={`card form ${shake ? "shake" : ""}`}
      onSubmit={onSubmit}
      onAnimationEnd={(e) => e.target === e.currentTarget && setShake(false)}
      noValidate
    >
      <label className="field">
        <span>Business name</span>
        <input
          name="business"
          value={business}
          maxLength={LIMITS.business}
          autoComplete="organization"
          placeholder="e.g. Acme Coffee"
          aria-invalid={!!show("business")}
          onChange={(e) => setBusiness(e.target.value)}
          onBlur={() => touch("business")}
        />
        {show("business") && <small className="field-error">{show("business")}</small>}
      </label>

      <label className="field">
        <span>Email or phone number</span>
        <div className={`input-wrap ${parsed ? "valid" : contactErr ? "invalid" : ""}`}>
          <input
            name="contact"
            value={contact}
            inputMode="email"
            autoComplete="email"
            placeholder="you@business.com or (555) 123-4567"
            aria-invalid={!!contactErr}
            onChange={(e) => setContact(e.target.value)}
            onBlur={() => touch("contact")}
          />
          {parsed && (
            <span className="kind-badge" key={parsed.kind}>
              <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
              {parsed.kind === "email" ? "Email" : "Phone"}
            </span>
          )}
        </div>
        {contactErr && <small className="field-error">{contactErr}</small>}
      </label>

      <label className="field">
        <span>How can we help?</span>
        <textarea
          name="message"
          value={message}
          rows={5}
          maxLength={LIMITS.messageMax}
          placeholder="Tell us about your team: how many people, how you pay them today, and what you'd like to do."
          aria-invalid={!!show("message")}
          onChange={(e) => setMessage(e.target.value)}
          onBlur={() => touch("message")}
        />
        <span className="field-foot">
          {show("message") ? <small className="field-error">{show("message")}</small> : <span />}
          {remaining < 500 && <small className="muted">{remaining} characters left</small>}
        </span>
      </label>

      {/* Honeypot for bots: hidden from people and screen readers. */}
      <input name="website" tabIndex={-1} autoComplete="off" className="hp" aria-hidden />

      {serverError && !serverError.field && <p className="error" role="alert">{serverError.error}</p>}
      <button className="button glow" disabled={sending}>
        {sending ? <span className="spinner" aria-label="Sending" /> : "Send message"}
      </button>
      <p className="fine">We only use these details to get back to you.</p>
    </form>
  );
}
