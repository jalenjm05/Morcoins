# Morcoin

**Worked today? Get paid today.**

Morcoin is building same-day pay through stablecoins: workers get access to their wages the same day they work. Once a manager approves their hours, they get paid in stablecoins that same day.

## The Problem

People earn money every shift but wait a week or two to receive it. Bills, gas and groceries don't wait for payday.

## Our Fix

Morcoin partners with businesses so that as soon as a manager approves hours, the worker is paid for them that day, with no waiting for the next pay cycle.

## Why Stablecoins

Stablecoins are digital dollars: each one is worth $1. They move in minutes, any day of the week, so pay isn't held up by bank schedules. Same-day pay also gives everyday workers a real reason to use crypto, which is how Morcoin drives adoption.

---

Live at **[morcoins.site](https://morcoins.site)** · Follow us on X: [@morcoins](https://x.com/morcoins)

## Website

This repo holds Morcoin's landing page and waitlist (Next.js).

- **`/`**: landing page plus signup. People give two things: an email and the name of the company they work for.
- **`/waitlist/<company>`**: a shareable page for each company's waitlist, showing how many people have joined. Variations like "Acme Inc." and "ACME corp" share one waitlist.
- **`/contact`**: for businesses. An interactive "you're the manager" demo (approve timesheets, watch workers get paid) next to a step-by-step contact form: business name, email or phone, then the inquiry with an optional topic, plus a review screen. Only a valid email address or phone number is accepted. Each inquiry is saved to the database and emailed to the team.
- **`/api/stats`**: signup counts per company for the team, never emails. Requires `Authorization: Bearer <ADMIN_TOKEN>`.
- **`/api/health`**: open it in a browser to check that signups are being saved. It says in plain words whether the database and email are connected, and never shows secrets.

### Run locally

```bash
npm install
npm run dev   # http://localhost:3000
```

Without a database, signups are saved to `.data/signups.json`, which is for local use only.

### Deploy (Vercel)

1. Import this repo in Vercel.
2. Add a Postgres database (Vercel → Storage → Supabase or Neon) and connect it to the project, then redeploy. The site finds the connection setting whether it's named `DATABASE_URL`, `POSTGRES_URL` or has a prefix (like `STORAGE_DATABASE_URL`). Row-level security is turned on for its tables, so Supabase's public API can't read them. Tables are created automatically. If the database is ever unavailable and email is set up (step 4), each signup is emailed to you instead so none are lost.
3. Set `ADMIN_TOKEN` to a long random string. See `.env.example`.
4. For contact-form emails, create a free [Resend](https://resend.com) account and an API key, then set:
   - `RESEND_API_KEY`: the key
   - `CONTACT_TO_EMAIL`: the inbox that receives inquiries. Until you verify your own domain in Resend, this must be the email your Resend account was created with.
   - `CONTACT_FROM_EMAIL` (optional): a sender on your verified domain, e.g. `Morcoin <hello@yourdomain.com>`.

   Redeploy after adding them. Inquiries are always saved to the `inquiries` table, even if an email fails to send.
