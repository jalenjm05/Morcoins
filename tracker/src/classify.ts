// Deterministic rules that turn a raw USDC transfer into a labeled record.
// No guessing: anything not in the address book is reported as unknown.

import type { Address, Config, Entry } from "./config.ts";

export type Direction = "incoming" | "outgoing" | "internal";

export interface Classified {
  direction: Direction;
  /** Our wallet involved (for internal: the sender). */
  wallet: Entry;
  /** The other side. For internal transfers, the receiving wallet. */
  counterpartyAddress: Address;
  counterpartyName: string | null;
  counterpartyKind: string | null;
  flags: string[];
}

export class AddressBook {
  readonly wallets: Map<string, Entry>;
  readonly contacts: Map<string, Entry>;

  constructor(cfg: Pick<Config, "wallets" | "contacts">) {
    this.wallets = new Map(cfg.wallets.map((w) => [w.address.toLowerCase(), w]));
    this.contacts = new Map(cfg.contacts.map((c) => [c.address.toLowerCase(), c]));
  }

  wallet(a: string) { return this.wallets.get(a.toLowerCase()); }
  known(a: string) { return this.wallet(a) ?? this.contacts.get(a.toLowerCase()); }
  allKnown(): Entry[] { return [...this.wallets.values(), ...this.contacts.values()]; }

  /**
   * Address-poisoning check: an unknown address whose first 4 and last 4 hex
   * characters match a known address. These are made to fool someone who only
   * glances at the start and end of an address.
   */
  lookalikeOf(a: string): Entry | undefined {
    const x = a.toLowerCase();
    if (this.known(x)) return undefined;
    return this.allKnown().find((e) => {
      const k = e.address.toLowerCase();
      return k.slice(2, 6) === x.slice(2, 6) && k.slice(-4) === x.slice(-4);
    });
  }
}

export function classify(book: AddressBook, from: Address, to: Address, amount: bigint): Classified {
  const fromW = book.wallet(from);
  const toW = book.wallet(to);
  if (!fromW && !toW) throw new Error(`transfer ${from} -> ${to} does not involve our wallets`);

  let direction: Direction;
  let wallet: Entry;
  let other: Address;
  if (fromW && toW) { direction = "internal"; wallet = fromW; other = to; }
  else if (fromW) { direction = "outgoing"; wallet = fromW; other = to; }
  else { direction = "incoming"; wallet = toW!; other = from; }

  const flags: string[] = [];
  const known = book.known(other);
  if (!known) {
    flags.push("unknown_counterparty");
    const look = book.lookalikeOf(other);
    if (look) flags.push(`lookalike_of:${look.name}`);
  }
  if (amount === 0n) flags.push("zero_value");

  return {
    direction,
    wallet,
    counterpartyAddress: other,
    counterpartyName: known?.name ?? null,
    counterpartyKind: known?.kind ?? null,
    flags,
  };
}

/** Exact decimal string for a token amount. Never uses floating point. */
export function formatUnits(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const v = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}
