import SignupForm from "./SignupForm";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ company?: string }>;
}) {
  const { company } = await searchParams;

  return (
    <main>
      <section className="hero">
        <p className="eyebrow">Early access</p>
        <h1>
          Worked today? <span className="accent">Get paid today.</span>
        </h1>
        <p className="lede">
          Morcoin gets you your wages the same day you work. Once your manager approves your
          hours, your pay arrives in stablecoins, which are digital dollars, that same day. No
          more waiting for payday.
        </p>
        <a href="#join" className="button">Get same-day pay at your job</a>
      </section>

      <section className="pillars">
        <article>
          <h2>The problem</h2>
          <p>
            You earn money every shift, but you wait a week or two to actually get it. Bills,
            gas and groceries don&apos;t wait for payday.
          </p>
        </article>
        <article>
          <h2>Our fix</h2>
          <p>
            As soon as your manager approves your hours, Morcoin pays you for them that same
            day. The money you earned is yours when you earn it.
          </p>
        </article>
        <article>
          <h2>Why stablecoins</h2>
          <p>
            Stablecoins are digital dollars: each one is worth $1. They move in minutes, any
            day of the week, so your pay isn&apos;t stuck waiting on bank schedules.
          </p>
        </article>
      </section>

      <section className="how">
        <h2 className="section-title">How it works</h2>
        <ol className="steps">
          <li>
            <strong>You work your shift.</strong> Clock in and do your job like you always do.
          </li>
          <li>
            <strong>Your manager approves your hours.</strong> The same approval your company
            already uses.
          </li>
          <li>
            <strong>You get paid that day.</strong> Your wages for those hours arrive in
            stablecoins the same day, not two weeks later.
          </li>
        </ol>
      </section>

      <section className="offer">
        <h2 className="section-title">What you&apos;re getting in on</h2>
        <div className="offer-grid">
          <div className="offer-card">
            <h3>For workers</h3>
            <ul>
              <li>Your pay the same day you earn it, once your hours are approved.</li>
              <li>Paid in digital dollars that stay worth $1 each.</li>
              <li>No more stretching to make it to payday.</li>
            </ul>
          </div>
          <div className="offer-card">
            <h3>For businesses</h3>
            <ul>
              <li>Offer same-day pay as a benefit that helps you hire and keep people.</li>
              <li>Pay runs off the hours your managers already approve.</li>
              <li>Morcoin handles the stablecoin side, so you don&apos;t have to.</li>
            </ul>
          </div>
        </div>
      </section>

      <section id="join" className="join">
        <h2 className="section-title">Want same-day pay where you work?</h2>
        <p className="section-lede">
          Join your company&apos;s waitlist. The more of your coworkers sign up, the stronger the
          case for bringing Morcoin to your job first.
        </p>
        <SignupForm initialCompany={company ?? ""} />
      </section>
    </main>
  );
}
