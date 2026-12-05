// Sending email (sign-up codes, wallet-change alerts).
//
// The console mailer prints messages to the server's terminal: fine for the
// demo and local testing, NOT for real users. In production plug in an email
// provider (Postmark, Amazon SES, Resend, ...) by implementing Mailer.

export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

export const consoleMailer: Mailer = {
  async send(to, subject, text) {
    console.log(`\n[email to ${to}] ${subject}\n${text.replace(/^/gm, "  ")}\n`);
  },
};

/** Keeps messages in memory; for tests. */
export function memoryMailer() {
  const sent: { to: string; subject: string; text: string }[] = [];
  const mailer: Mailer = { async send(to, subject, text) { sent.push({ to, subject, text }); } };
  return { mailer, sent };
}
