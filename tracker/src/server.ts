// Local web server for the dashboard. Read-only: it serves the page, a JSON
// summary and the CSV export. It has no way to move money.

import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { Config } from "./config.ts";
import type { Ledger } from "./db.ts";
import { buildSummary, type SyncStatus } from "./summary.ts";
import { rows, toCsv } from "./report.ts";

const PAGE = new URL("./dashboard.html", import.meta.url);

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'",
};

export function startServer(opts: { cfg: Config; ledger: Ledger; status: SyncStatus; demo: boolean; host: string; port: number }): Promise<Server> {
  const { cfg, ledger, status, demo } = opts;
  const server = createServer((req, res) => {
    const send = (code: number, type: string, body: string, extra: Record<string, string> = {}) => {
      res.writeHead(code, { "Content-Type": type, ...SECURITY_HEADERS, ...extra });
      res.end(body);
    };
    if (req.method !== "GET" && req.method !== "HEAD") return send(405, "text/plain", "Read-only dashboard", { Allow: "GET" });
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    try {
      if (path === "/") return send(200, "text/html; charset=utf-8", readFileSync(PAGE, "utf8"));
      if (path === "/api/summary") return send(200, "application/json", JSON.stringify(buildSummary(cfg, ledger, status, demo)));
      if (path === "/export.csv") {
        const day = new Date().toISOString().slice(0, 10);
        return send(200, "text/csv; charset=utf-8", toCsv(rows(cfg, ledger)), { "Content-Disposition": `attachment; filename="morcoin-transfers-${day}.csv"` });
      }
      return send(404, "text/plain", "Not found");
    } catch (e) {
      console.error(e);
      return send(500, "text/plain", "Something went wrong building the dashboard. Check the tracker's terminal output.");
    }
  });
  return new Promise((resolve) => server.listen(opts.port, opts.host, () => resolve(server)));
}
