import type { Metadata } from "next";
import ContactForm from "./ContactForm";

export const metadata: Metadata = {
  title: "Contact Morcoin: bring same-day pay to your team",
  description: "Businesses: tell us about your team and we'll get in touch about offering same-day pay in stablecoins.",
};

export default function ContactPage() {
  return (
    <main className="contact">
      <section className="contact-grid">
        <div className="contact-copy">
          <p className="eyebrow fade-up">For businesses</p>
          <h1 className="fade-up d1">
            Bring same-day pay <span className="accent">to your team.</span>
          </h1>
          <p className="lede fade-up d2">
            Tell us about your business and what you&apos;re looking for. We&apos;ll get back to you
            to talk about offering Morcoin to your people.
          </p>
          <ul className="contact-points fade-up d3">
            <li>Pay runs off the hours your managers already approve</li>
            <li>Workers get paid in stablecoins the same day</li>
            <li>A benefit that helps you hire and keep people</li>
          </ul>
        </div>
        <div className="fade-up d2">
          <ContactForm />
        </div>
      </section>
    </main>
  );
}
