// Signup storage. Uses Postgres when a database URL is set (production), otherwise a
// local JSON file so the site runs with zero setup during development.
// Works with any Postgres host (Supabase, Neon, ...) over a standard connection.
import postgres from "postgres";
import { promises as fs } from "fs";
import path from "path";

export type NewSignup = {
  email: string;
  companyName: string;
  companySlug: string;
};

export type WaitlistResult =
  // position and companyTotal are missing when the signup was emailed because the database was down.
  | { status: "joined"; companyName: string; companySlug: string; position?: number; companyTotal?: number }
  | { status: "duplicate" };

export type NewInquiry = {
  businessName: string;
  contact: string;
  contactKind: "email" | "phone";
  topic: string | null;
  message: string;
};

export type CompanySummary = { companyName: string; companySlug: string; total: number };

export type Stats = {
  totalSignups: number;
  totalCompanies: number;
  topCompanies: CompanySummary[];
};

interface Store {
  addSignup(s: NewSignup): Promise<WaitlistResult>;
  getCompany(slug: string): Promise<CompanySummary | null>;
  getStats(): Promise<Stats>;
  addInquiry(i: NewInquiry): Promise<void>;
}

type Row = NewSignup & { id: number; createdAt: string };

// ---------- Finding the database ----------

const PREFERRED = ["DATABASE_URL", "POSTGRES_URL", "NEON_DATABASE_URL"];
const LOOKS_LIKE_DB = /^postgres(ql)?:\/\//i;

/**
 * Vercel's database integrations don't always name the setting DATABASE_URL: a custom
 * prefix gives e.g. STORAGE_DATABASE_URL, and older setups only set POSTGRES_URL.
 * Accept any of them. Returns the setting's name (never logged with its value).
 */
export function findDatabaseUrl(): { name: string; url: string } | null {
  const env = process.env;
  for (const name of PREFERRED) {
    const url = env[name]?.trim();
    if (url && LOOKS_LIKE_DB.test(url)) return { name, url };
  }
  for (const name of Object.keys(env).sort()) {
    const url = env[name]?.trim();
    if (/_(DATABASE_URL|POSTGRES_URL)$/.test(name) && url && LOOKS_LIKE_DB.test(url)) return { name, url };
  }
  return null;
}

/**
 * Opens a connection pool. Query options in the URL (e.g. Supabase's sslmode=require&supa=base-pooler.x)
 * are dropped, because the driver would forward unknown ones to the server, which can reject them.
 * prepare: false keeps it compatible with connection poolers such as Supabase's (port 6543).
 */
function connect(url: string) {
  const u = new URL(url);
  const sslmode = u.searchParams.get("sslmode");
  const local = ["localhost", "127.0.0.1", "::1"].includes(u.hostname);
  u.search = "";
  return postgres(u.toString(), {
    ssl: sslmode === "disable" || (local && !sslmode) ? false : "require", // encrypted, like sslmode=require
    prepare: false,
    fetch_types: false,
    max: 3,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => {},
  });
}

/** Plain-language reason a database call failed, safe to show publicly (no hosts or passwords). */
export function describeDbError(e: unknown): string {
  const code = String((e as { code?: unknown })?.code ?? "");
  const m = (e instanceof Error ? e.message : String(e)).toLowerCase();
  if (code === "28P01" || code === "28000" || m.includes("password authentication failed")) return "The database rejected the username or password in the database setting.";
  if (m.includes("tenant or user not found")) return "The database rejected the username in the database setting.";
  if (code === "ERR_INVALID_URL" || m.includes("invalid url")) return "The database setting isn't a valid database address.";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "The database server's address couldn't be found.";
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "CONNECT_TIMEOUT" || code === "ETIMEDOUT") return "The database server couldn't be reached. If it's a free Supabase project, check that it isn't paused.";
  if (code === "3D000") return "The database named in the setting doesn't exist.";
  if (code === "42501") return "The database user isn't allowed to create or change the tables.";
  return `The database returned an error${code ? ` (code ${code})` : ""}.`;
}

function buildStats(rows: Row[]): Stats {
  const companies = new Map<string, CompanySummary>();

  for (const r of rows) {
    const c = companies.get(r.companySlug) ?? { companyName: r.companyName, companySlug: r.companySlug, total: 0 };
    c.total++;
    companies.set(r.companySlug, c);
  }
  return {
    totalSignups: rows.length,
    totalCompanies: companies.size,
    topCompanies: [...companies.values()].sort((a, b) => b.total - a.total).slice(0, 50),
  };
}

// ---------- Local JSON file (development) ----------

class FileStore implements Store {
  private file = path.join(process.cwd(), ".data", "signups.json");
  private inquiryFile = path.join(process.cwd(), ".data", "inquiries.json");
  private queue: Promise<unknown> = Promise.resolve();

  private async read(): Promise<Row[]> {
    try {
      return JSON.parse(await fs.readFile(this.file, "utf8")) as Row[];
    } catch {
      return [];
    }
  }

  // Serialize writes so concurrent signups in dev don't clobber each other.
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  addSignup(s: NewSignup): Promise<WaitlistResult> {
    return this.locked(async () => {
      const rows = await this.read();
      if (rows.some((r) => r.email === s.email)) return { status: "duplicate" as const };
      const row: Row = { ...s, id: rows.length + 1, createdAt: new Date().toISOString() };
      rows.push(row);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(this.file, JSON.stringify(rows, null, 2));
      const coworkers = rows.filter((r) => r.companySlug === s.companySlug);
      return {
        status: "joined" as const,
        companyName: coworkers[0].companyName,
        companySlug: s.companySlug,
        position: coworkers.length,
        companyTotal: coworkers.length,
      };
    });
  }

  async getCompany(slug: string): Promise<CompanySummary | null> {
    const rows = (await this.read()).filter((r) => r.companySlug === slug);
    return rows.length ? { companyName: rows[0].companyName, companySlug: slug, total: rows.length } : null;
  }

  async getStats(): Promise<Stats> {
    return buildStats(await this.read());
  }

  addInquiry(i: NewInquiry): Promise<void> {
    return this.locked(async () => {
      let rows: unknown[] = [];
      try {
        rows = JSON.parse(await fs.readFile(this.inquiryFile, "utf8"));
      } catch {}
      rows.push({ ...i, id: rows.length + 1, createdAt: new Date().toISOString() });
      await fs.mkdir(path.dirname(this.inquiryFile), { recursive: true });
      await fs.writeFile(this.inquiryFile, JSON.stringify(rows, null, 2));
    });
  }
}

// ---------- Postgres (production) ----------

class PostgresStore implements Store {
  private sql;
  constructor(url: string) {
    this.sql = connect(url);
  }
  private ready: Promise<unknown> | null = null;

  private init() {
    this.ready ??= (async () => {
      await this.sql`
        CREATE TABLE IF NOT EXISTS signups (
          id            BIGSERIAL PRIMARY KEY,
          email         TEXT NOT NULL UNIQUE,
          company_name  TEXT NOT NULL,
          company_slug  TEXT NOT NULL,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
        )`;
      await this.sql`CREATE INDEX IF NOT EXISTS signups_company_slug_idx ON signups (company_slug, id)`;
      await this.sql`
        CREATE TABLE IF NOT EXISTS inquiries (
          id             BIGSERIAL PRIMARY KEY,
          business_name  TEXT NOT NULL,
          contact        TEXT NOT NULL,
          contact_kind   TEXT NOT NULL,
          message        TEXT NOT NULL,
          created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
        )`;
      await this.sql`ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS topic TEXT`;
      // Supabase exposes tables through a public API unless row-level security is on. With RLS on and
      // no policies, only this server's direct connection (the table owner) can read the emails.
      await this.sql`ALTER TABLE signups ENABLE ROW LEVEL SECURITY`;
      await this.sql`ALTER TABLE inquiries ENABLE ROW LEVEL SECURITY`;
    })().catch((e) => {
      this.ready = null; // retry on next request
      throw e;
    });
    return this.ready;
  }

  async addSignup(s: NewSignup): Promise<WaitlistResult> {
    await this.init();
    const inserted = await this.sql`
      INSERT INTO signups (email, company_name, company_slug)
      VALUES (${s.email}, ${s.companyName}, ${s.companySlug})
      ON CONFLICT (email) DO NOTHING
      RETURNING id`;
    if (inserted.length === 0) return { status: "duplicate" };
    const id = inserted[0].id;
    const [row] = await this.sql`
      SELECT
        (SELECT company_name FROM signups WHERE company_slug = ${s.companySlug} ORDER BY id LIMIT 1) AS company_name,
        (SELECT count(*) FROM signups WHERE company_slug = ${s.companySlug} AND id <= ${id})::int AS position,
        (SELECT count(*) FROM signups WHERE company_slug = ${s.companySlug})::int AS total`;
    return {
      status: "joined",
      companyName: row.company_name,
      companySlug: s.companySlug,
      position: row.position,
      companyTotal: row.total,
    };
  }

  async getCompany(slug: string): Promise<CompanySummary | null> {
    await this.init();
    const [row] = await this.sql`
      SELECT (array_agg(company_name ORDER BY id))[1] AS company_name, count(*)::int AS total
      FROM signups WHERE company_slug = ${slug}`;
    return row && row.total > 0 ? { companyName: row.company_name, companySlug: slug, total: row.total } : null;
  }

  async getStats(): Promise<Stats> {
    await this.init();
    const rows = await this.sql`SELECT id, company_name, company_slug FROM signups ORDER BY id`;
    return buildStats(
      rows.map((r) => ({
        id: Number(r.id),
        email: "",
        companyName: r.company_name,
        companySlug: r.company_slug,
        createdAt: "",
      })),
    );
  }

  async addInquiry(i: NewInquiry): Promise<void> {
    await this.init();
    await this.sql`
      INSERT INTO inquiries (business_name, contact, contact_kind, topic, message)
      VALUES (${i.businessName}, ${i.contact}, ${i.contactKind}, ${i.topic}, ${i.message})`;
  }
}

let store: Store | null = null;
export function getStore(): Store {
  if (!store) {
    const db = findDatabaseUrl();
    if (db) store = new PostgresStore(db.url);
    else if (process.env.VERCEL) throw new Error("No database is connected: set DATABASE_URL (Vercel → Storage → connect a Postgres database).");
    else store = new FileStore();
  }
  return store;
}

/** For the status page: is the database reachable right now? */
export async function checkDatabase(): Promise<
  { status: "connected"; setting: string } | { status: "missing" } | { status: "error"; setting: string; reason: string }
> {
  const db = findDatabaseUrl();
  if (!db) return { status: "missing" };
  try {
    await getStore().getCompany("health-check"); // a light query; also creates the tables on first run
    return { status: "connected", setting: db.name };
  } catch (e) {
    console.error("health: database check failed", e);
    return { status: "error", setting: db.name, reason: describeDbError(e) };
  }
}
