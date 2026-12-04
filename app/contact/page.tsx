import type { Metadata } from "next";
import ContactForm from "./ContactForm";
import ManagerDemo from "./ManagerDemo";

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
            Bring same-day pay <span className="accent shimmer">to your team.</span>
          </h1>
          <p className="lede fade-up d2">
            Your managers approve hours like they already do. Your people get paid in stablecoins
            that same day. Try it below, then tell us about your business.
          </p>
          <div className="fade-up d3">
            <ManagerDemo />
          </div>
        </div>
        <div className="contact-form-col fade-up d2" id="form">
          <ContactForm />
        </div>
      </section>
    </main>
  );
}
