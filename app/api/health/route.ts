import { NextResponse } from "next/server";
import { emailConfigured } from "@/lib/email";
import { checkDatabase } from "@/lib/store";

export const dynamic = "force-dynamic";

// Plain-language status for the team: open /api/health in a browser.
// Shows whether signups can be saved. Never shows secrets, emails or connection details.
export async function GET() {
  const db = await checkDatabase();
  const email = emailConfigured();

  const database =
    db.status === "connected"
      ? `Connected (using the ${db.setting} setting). Signups are being saved.`
      : db.status === "missing"
        ? "Not connected. No database setting was found on this deployment. In Vercel, open the project's Storage tab, connect a Postgres database, then redeploy."
        : `Error (using the ${db.setting} setting): ${db.reason}`;

  const signups =
    db.status === "connected"
      ? "Working."
      : email
        ? "Working on backup: each signup is emailed to you until the database is fixed."
        : "Not working: there's no database and no email backup, so signups can't be saved.";

  return NextResponse.json(
    {
      ok: db.status === "connected",
      signups,
      database,
      email: email ? "Set up (RESEND_API_KEY and CONTACT_TO_EMAIL found)." : "Not set up (RESEND_API_KEY or CONTACT_TO_EMAIL missing).",
    },
    { status: db.status === "connected" ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
