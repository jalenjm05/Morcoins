// Validation shared by the contact form (browser) and the contact API (server).

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Hidden anti-bot field. A meaningless name so browsers and password managers never autofill it. */
export const HONEYPOT = "mc_hp_field";

export type ContactKind = "email" | "phone";
export type Contact = { kind: ContactKind; value: string; display: string };

/**
 * Accepts only a real-looking email address or phone number; anything else returns null.
 * Phones may use spaces, dashes, dots, parentheses and a leading +, and must have 10–15 digits.
 */
export function classifyContact(raw: string): Contact | null {
  const v = raw.trim();
  if (!v || v.length > 254) return null;

  if (v.includes("@")) {
    return EMAIL_RE.test(v) && !v.includes("..") ? { kind: "email", value: v.toLowerCase(), display: v.toLowerCase() } : null;
  }

  if (!/^\+?[\d\s().-]+$/.test(v)) return null;
  const digits = v.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return null;
  if (/^(\d)\1+$/.test(digits)) return null; // e.g. 0000000000
  const plus = v.startsWith("+");
  return { kind: "phone", value: (plus ? "+" : "") + digits, display: formatPhone(digits, plus) };
}

function formatPhone(d: string, plus: boolean): string {
  if (!plus && d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 11 && d.startsWith("1")) return `+1 (${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  return (plus ? "+" : "") + d;
}

export const LIMITS = { business: 120, messageMin: 10, messageMax: 5000 };

/** Optional quick-pick topics on the contact form. `prompt` becomes the message placeholder. */
export const TOPICS = [
  { value: "same-day-pay", label: "Same-day pay for my team", prompt: "How many people are on your team, and how do you pay them today?" },
  { value: "how-it-works", label: "How stablecoin pay works", prompt: "What would you like to know about how it works?" },
  { value: "pricing", label: "Pricing", prompt: "Tell us roughly how many people you'd pay, and we'll talk pricing." },
  { value: "partnership", label: "Partnership", prompt: "What kind of partnership do you have in mind?" },
  { value: "other", label: "Something else", prompt: "What's on your mind?" },
] as const;

export function topicLabel(value: unknown): string | null {
  return TOPICS.find((t) => t.value === value)?.label ?? null;
}

export function cleanText(s: unknown, max: number): string {
  return typeof s === "string" ? s.replace(/\r\n/g, "\n").trim().slice(0, max) : "";
}
