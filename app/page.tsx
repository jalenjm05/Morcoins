import type { Metadata } from "next";
import SignupForm from "./SignupForm";
import AudienceToggle from "./components/AudienceToggle";
import HowItWorks from "./components/HowItWorks";
import PayCalculator from "./components/PayCalculator";
import PayFlow from "./components/PayFlow";
import Reveal from "./components/Reveal";

export const metadata: Metadata = { alternates: { canonical: "/" } };

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ company?: string }>;
}) {
  const { company } = await searchParams;

  return (
    <main>
      <section className="hero hero-split">
        <div className="hero-copy">
          <p className="status-pill fade-up">
            <span className="status-dot" aria-hidden />
            We&apos;re building same-day pay through stablecoins
          </p>
          <h1 className="fade-up d1">
            Worked today? <span className="accent shimmer">Get paid today.</span>
          </h1>
          <p className="lede fade-up d2">
            Morcoin is building a way to get your wages the same day you work. Once your manager
            approves your hours, your pay is sent in stablecoins, which are digital dollars, that
            same day. Join the early access waitlist to help bring it to your job.
          </p>
          <div className="hero-actions fade-up d3">
            <a href="#join" className="button glow">Join the waitlist</a>
            <a href="#calculator" className="button ghost">Estimate your pay</a>
          </div>
        </div>
        <div className="hero-visual fade-up d2">
          <PayFlow />
        </div>
      </section>

      <section className="pillars">
        <Reveal as="article">
          <h2>The problem</h2>
          <p>
            You earn money every shift, but you wait a week or two to actually get it. Bills,
            gas and groceries don&apos;t wait for payday.
          </p>
        </Reveal>
        <Reveal as="article" delay={100}>
          <h2>Our fix</h2>
          <p>
            As soon as your manager approves your hours, Morcoin pays you for them that same
            day. The money you earned is yours when you earn it.
          </p>
        </Reveal>
        <Reveal as="article" delay={200}>
          <h2>Why stablecoins</h2>
          <p>
            Stablecoins are digital dollars: each one is worth $1. They move in minutes, any
            day of the week, so your pay isn&apos;t stuck waiting on bank schedules.
          </p>
        </Reveal>
      </section>

      <section id="calculator">
        <Reveal>
          <h2 className="section-title">Estimate what you could take home</h2>
          <p className="section-lede">
            Slide to match your pay and schedule. These numbers are estimates for illustration,
            not a promise of pay.
          </p>
        </Reveal>
        <Reveal delay={100}>
          <PayCalculator />
        </Reveal>
      </section>

      <section className="how">
        <Reveal>
          <h2 className="section-title">How it works</h2>
        </Reveal>
        <Reveal delay={100}>
          <HowItWorks />
        </Reveal>
      </section>

      <section className="offer">
        <Reveal>
          <h2 className="section-title">What you&apos;re getting in on</h2>
        </Reveal>
        <Reveal delay={100}>
          <AudienceToggle />
        </Reveal>
      </section>

      <section id="join" className="join">
        <Reveal>
          <h2 className="section-title">Want same-day pay where you work?</h2>
          <p className="section-lede">
            Join your company&apos;s waitlist. The more of your coworkers sign up, the stronger the
            case for bringing Morcoin to your job first.
          </p>
        </Reveal>
        <Reveal delay={100}>
          <SignupForm initialCompany={company ?? ""} />
        </Reveal>
      </section>
    </main>
  );
}
