import { NextResponse } from "next/server";
import { companySlug, cleanCompanyName } from "@/lib/company";
import { EMAIL_RE, HONEYPOT } from "@/lib/contact";
import { sendSignupEmail } from "@/lib/email";
import { getStore } from "@/lib/store";

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  // Honeypot: real people never see or fill this field; bots often do.
  const trap = body[HONEYPOT];
  if (typeof trap === "string" && trap.trim() !== "") {
    return NextResponse.json({ status: "duplicate" });
  }

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email) || email.length > 254) {
    return NextResponse.json({ error: "Please enter a valid email address." }, { status: 400 });
  }

  const companyName = cleanCompanyName(typeof body.company === "string" ? body.company : "");
  const slug = companySlug(companyName);
  if (!slug) {
    return NextResponse.json({ error: "Please tell us the company you work for." }, { status: 400 });
  }

  try {
    const result = await getStore().addSignup({
      email,
      companyName,
      companySlug: slug,
    });
    return NextResponse.json(result);
  } catch (err) {
    console.error("signup: database save failed", err);
  }

  // Database is down or not connected: email the signup to the team so it isn't lost.
  try {
    await sendSignupEmail({ email, companyName });
    return NextResponse.json({ status: "joined", companyName, companySlug: slug });
  } catch (err) {
    console.error("signup: backup email failed too", err);
    return NextResponse.json(
      { error: "We couldn't save your signup just now. Please try again in a few minutes." },
      { status: 503 },
    );
  }
}
