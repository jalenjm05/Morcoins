import { NextResponse } from "next/server";
import { HONEYPOT, LIMITS, classifyContact, cleanText, topicLabel } from "@/lib/contact";
import { sendInquiryEmail } from "@/lib/email";
import { getStore } from "@/lib/store";

const bad = (field: string, error: string) => NextResponse.json({ field, error }, { status: 400 });

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  // Honeypot: hidden from people; bots tend to fill it. Pretend success.
  const trap = body[HONEYPOT];
  if (typeof trap === "string" && trap.trim() !== "") {
    return NextResponse.json({ ok: true });
  }

  const businessName = cleanText(body.business, LIMITS.business).replace(/\s+/g, " ");
  if (!businessName) return bad("business", "Please enter your business name.");

  const contact = classifyContact(typeof body.contact === "string" ? body.contact : "");
  if (!contact) return bad("contact", "Enter a valid email address or phone number.");

  const topic = topicLabel(body.topic); // unknown values are dropped
  const message = cleanText(body.message, LIMITS.messageMax);
  if (message.length < LIMITS.messageMin) return bad("message", "Tell us a little more about what you need.");

  // Save first so an inquiry is never lost, then email it. Either one succeeding is enough.
  const [saved, emailed] = await Promise.allSettled([
    Promise.resolve().then(() =>
      getStore().addInquiry({ businessName, contact: contact.value, contactKind: contact.kind, topic, message }),
    ),
    sendInquiryEmail({ businessName, contact, topic, message }),
  ]);
  if (saved.status === "rejected") console.error("contact: save failed", saved.reason);
  if (emailed.status === "rejected") console.error("contact: email failed", emailed.reason);

  const delivered =
    saved.status === "fulfilled" || (emailed.status === "fulfilled" && emailed.value === "sent");
  if (!delivered) {
    return NextResponse.json({ error: "We couldn't send your message. Please try again." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
