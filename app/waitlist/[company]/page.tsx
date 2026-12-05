import type { Metadata } from "next";
import { getStore, type CompanySummary } from "@/lib/store";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ company: string }> };

/** undefined = the database couldn't be reached; the page still renders with neutral copy. */
async function lookup(slug: string): Promise<CompanySummary | null | undefined> {
  try {
    return await getStore().getCompany(slug);
  } catch (err) {
    console.error("waitlist page: lookup failed", err);
    return undefined;
  }
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { company } = await params;
  const summary = await lookup(company);
  const name = summary?.companyName;
  return {
    title: name ? `Same-day pay at ${name}` : "Bring same-day pay to your job",
    description: name
      ? `Join the ${name} waitlist and help bring same-day pay in stablecoins to your job.`
      : "Be the first from your company to ask for same-day pay with Morcoin.",
  };
}

export default async function CompanyWaitlist({ params }: Props) {
  const { company } = await params;
  const summary = await lookup(company);
  const name = summary?.companyName ?? null;
  const joinHref = name ? `/?company=${encodeURIComponent(name)}#join` : "/#join";

  return (
    <main className="hero company">
      <p className="eyebrow">Company waitlist</p>
      {summary ? (
        <>
          <h1>
            <span className="accent">{summary.companyName}</span>
          </h1>
          <p className="count">
            <strong>{summary.total}</strong> {summary.total === 1 ? "person has" : "people have"} joined
          </p>
          <p className="lede">
            People at {summary.companyName} want to get paid the same day they work. Add your
            name. The more coworkers join, the stronger the case for bringing Morcoin here first.
          </p>
        </>
      ) : summary === undefined ? (
        <>
          <h1>Join your company&apos;s waitlist.</h1>
          <p className="lede">Add your name to ask for same-day pay with Morcoin at your job.</p>
        </>
      ) : (
        <>
          <h1>No one has started this waitlist yet.</h1>
          <p className="lede">Be the first from your company to ask for same-day pay.</p>
        </>
      )}
      <a className="button" href={joinHref}>Join this waitlist</a>
    </main>
  );
}
