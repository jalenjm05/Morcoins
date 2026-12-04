// Sends contact-form inquiries to the team's inbox through Resend (https://resend.com).
import type { Contact } from "./contact";

export type InquiryEmail = { businessName: string; contact: Contact; topic: string | null; message: string };

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Returns "skipped" when email isn't configured; throws if Resend rejects the send. */
export async function sendInquiryEmail(i: InquiryEmail): Promise<"sent" | "skipped"> {
  const key = process.env.RESEND_API_KEY;
  const to = process.env.CONTACT_TO_EMAIL?.split(",").map((s) => s.trim()).filter(Boolean);
  if (!key || !to?.length) {
    console.warn("contact: RESEND_API_KEY or CONTACT_TO_EMAIL not set; inquiry saved but not emailed");
    return "skipped";
  }
  const from = process.env.CONTACT_FROM_EMAIL || "Morcoin Contact <onboarding@resend.dev>";
  const subjectName = i.businessName.replace(/[\r\n]+/g, " ").slice(0, 80);
  const contactLabel = i.contact.kind === "email" ? "Email" : "Phone";
  const contactHtml =
    i.contact.kind === "email"
      ? `<a href="mailto:${esc(i.contact.value)}">${esc(i.contact.display)}</a>`
      : `<a href="tel:${esc(i.contact.value)}">${esc(i.contact.display)}</a>`;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from,
      to,
      subject: `New business inquiry: ${subjectName}`,
      ...(i.contact.kind === "email" ? { reply_to: i.contact.value } : {}),
      text: `Business: ${i.businessName}\n${contactLabel}: ${i.contact.display}\n${i.topic ? `Topic: ${i.topic}\n` : ""}\n${i.message}\n`,
      html: `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5">
  <h2 style="margin:0 0 12px">New business inquiry</h2>
  <p style="margin:0"><strong>Business:</strong> ${esc(i.businessName)}</p>
  <p style="margin:0${i.topic ? "" : " 0 16px"}"><strong>${contactLabel}:</strong> ${contactHtml}</p>
  ${i.topic ? `<p style="margin:0 0 16px"><strong>Topic:</strong> ${esc(i.topic)}</p>` : ""}
  <div style="white-space:pre-wrap;padding:12px 14px;background:#f4f5f8;border-radius:8px">${esc(i.message)}</div>
  <p style="color:#888;font-size:12px;margin-top:16px">Sent from the contact form on the Morcoin website.</p>
</div>`,
    }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return "sent";
}
