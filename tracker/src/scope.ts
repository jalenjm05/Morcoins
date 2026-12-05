// Who may see what. Every dashboard request is answered through a Scope, so a
// worker only ever sees their own pay and a business only its own wallet.
// Filtering happens here on the server; the page never receives data outside
// the viewer's scope.

import type { Accounts, User } from "./accounts.ts";
import type { Address, Config, Entry } from "./config.ts";
import type { StoredTransfer } from "./db.ts";

export interface Scope {
  kind: "all" | "business" | "worker";
  viewer: { name: string; email: string; role: User["role"]; businessName: string | null };
  /** The ledger seen from the viewer's side: "our wallets" are theirs. */
  cfg: Config;
  /** Which recorded transfers the viewer may see. */
  allows: (t: StoredTransfer) => boolean;
}

const lc = (a: string) => a.toLowerCase();

/** Every name we know for an address: tracker config first, then accounts. */
function directory(cfg: Config, accounts: Accounts): Map<string, Entry> {
  const m = new Map<string, Entry>();
  for (const b of accounts.businesses()) m.set(lc(b.payoutWallet), { address: b.payoutWallet, name: b.name, kind: "business" });
  for (const u of accounts.users()) if (u.wallet) m.set(lc(u.wallet), { address: u.wallet, name: u.name, kind: u.role === "worker" ? "employee" : u.role });
  for (const e of [...cfg.contacts, ...cfg.wallets]) m.set(lc(e.address), e);
  return m;
}

function view(cfg: Config, wallets: Entry[], names: Map<string, Entry>): Config {
  const mine = new Set(wallets.map((w) => lc(w.address)));
  return { ...cfg, wallets, contacts: [...names.values()].filter((e) => !mine.has(lc(e.address))) };
}

export function scopeFor(cfg: Config, accounts: Accounts, user: User): Scope {
  const names = directory(cfg, accounts);
  const business = user.businessId ? accounts.business(user.businessId) : undefined;
  const viewer = { name: user.name, email: user.email, role: user.role, businessName: business?.name ?? null };

  if (user.role === "admin") {
    return { kind: "all", viewer, cfg: view(cfg, cfg.wallets, names), allows: () => true };
  }
  if (!business) throw new Error(`${user.email} is not linked to a business`);
  const payout = business.payoutWallet;
  const isPayout = (a: Address) => lc(a) === lc(payout);

  if (user.role === "manager") {
    const wallet: Entry = { address: payout, name: "Payout wallet", kind: "payout" };
    return { kind: "business", viewer, cfg: view(cfg, [wallet], names), allows: (t) => isPayout(t.from) || isPayout(t.to) };
  }

  // Worker: only payments between their own wallet and their employer's payout wallet.
  // Before they've added a wallet (or while their employer hasn't confirmed them), nothing.
  if (!user.wallet || user.status !== "active") {
    return { kind: "worker", viewer, cfg: { ...cfg, wallets: [], contacts: [] }, allows: () => false };
  }
  const own = user.wallet;
  const isOwn = (a: Address) => lc(a) === lc(own);
  const me: Entry = { address: own, name: "You", kind: "worker" };
  const employer: Entry = { address: payout, name: business.name, kind: "employer" };
  return {
    kind: "worker",
    viewer,
    cfg: { ...cfg, wallets: [me], contacts: [employer] },
    allows: (t) => (isOwn(t.to) && isPayout(t.from)) || (isOwn(t.from) && isPayout(t.to)),
  };
}
