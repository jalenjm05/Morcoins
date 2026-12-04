# Morcoin USDC Tracker

A read-only program that watches Morcoin's business wallets on **Base** and records every **USDC** payment in or out. It works like a bank statement for our on-chain money.

It follows fixed rules and uses no AI: the same blockchain data always produces the same ledger. It never holds private keys and cannot send money.

## What it does

- **Watches live.** Polls Base every few seconds and prints each new transfer once it is final.
- **Labels every transfer** from our address book: `incoming` (customer to us), `outgoing` (us to an employee or vendor), or `internal` (between our own wallets, not income or spending).
- **Accepts only real USDC.** Only Circle's official USDC contract counts. Fake "USDC" tokens sent to our wallets are ignored.
- **Flags anything suspicious:**
  - `unknown_counterparty`: the address isn't in the address book.
  - `lookalike_of:<name>`: an unknown address whose start and end match a known one, a sign of address poisoning. Never copy addresses from these transfers.
  - `zero_value`: a 0 USDC transfer, often part of the same scam.
- **Waits for confirmations** (10 blocks by default, about 20 seconds on Base) before recording a transfer.
- **Never double-counts.** Each transfer is stored once, keyed by transaction and log position, even after crashes or restarts.
- **Reconciles balances.** After each sync, it compares each wallet's ledger balance (opening balance + received − sent) with its real on-chain balance and alerts on any difference.
- **Records gas fees** (in ETH) for transactions our wallets paid for. A batch payment's fee appears once, not per recipient.
- **Exports CSV** for bookkeeping, oldest first, with a Basescan link for each transfer.

## Dashboard

A live web page for managers and owners, written in plain language.

![Dashboard](docs/dashboard.png)

Try it with simulated data (no wallets or network needed):

```bash
npm run tracker -- dashboard --demo
```

It prints one-time sign-in links for a Morcoin admin, a manager and a worker at each of two demo businesses. Open each in its own private window to compare what each person sees. With your real config, drop `--demo`.

What it shows:

- **Health banner**: green when our records match the blockchain for every wallet. It turns red if they don't, or if the blockchain can't be reached.
- **Key numbers**: money in our wallets right now, wages paid, money received, and how many items need attention.
- **Money in and out** per day (per hour for "Today"), with a table view.
- **Our wallets**: each balance, and when it was last checked against the blockchain.
- **Needs attention**: possible scams, unknown senders or recipients, and balance mismatches, each explained in a sentence with a link to proof.
- **Employee pay**: what each person was paid in the period, including today.
- **Activity**: every payment as a sentence ("Payroll paid Maya Johnson") with a link to its public record on Basescan. Filter by type or search by name.
- Filters for date range and wallet apply to the whole page. There's also a CSV download.

The `dashboard` command also keeps syncing, so you don't need a separate `watch`. The page refreshes every 5 seconds.

The dashboard is read-only: it cannot move money.

## Accounts and who sees what

Everyone signs in with a **passkey** (Face ID, fingerprint or device PIN). There are no passwords to leak or phish.

| Role | Sees |
|---|---|
| `worker` | Only payments from their employer's payout wallet to their own wallet: "Bean There Coffee paid you $143.00" |
| `manager` | Only their own business: its payout wallet, its workers' pay, its alerts |
| `admin` | Morcoin staff: every business |

This is enforced on the server for every request (`src/scope.ts`). The page never receives data outside the viewer's scope.

**Setting people up** (Morcoin staff, on the server):

```bash
# First Morcoin admin
npm run tracker -- accounts add-person --role admin --email you@morcoin.com --name "Your Name"

# Onboard a business: its payout wallet must also be listed under "wallets" in config/wallets.json
npm run tracker -- accounts add-business --name "Bean There Coffee" --wallet 0x…
npm run tracker -- accounts add-person --role manager --business "Bean There Coffee" --email rosa@… --name "Rosa Diaz"
npm run tracker -- accounts add-person --role worker  --business "Bean There Coffee" --email maya@… --name "Maya Johnson" --wallet 0x…

npm run tracker -- accounts list
npm run tracker -- accounts invite  --email maya@…   # new link, e.g. for a new phone
npm run tracker -- accounts disable --email maya@…   # blocks sign-in immediately
```

Each `add-person` prints a **one-time invite link**. The person opens it and creates a passkey, and the link stops working. Links expire after 72 hours. Send them privately: whoever opens an unused link can claim that account.

Adding a new payout wallet to the config is safe on an existing ledger: the tracker back-fills that wallet's history on its next run.

**Security details:**
- Invite and session tokens are random 256-bit values. Only their hashes are stored, so a copy of the database can't be used to sign in.
- Sessions last 12 hours, in an `HttpOnly`, `SameSite=Strict` cookie (also `Secure` over HTTPS).
- Sign-in requests are rate-limited, and must come from the dashboard's own address.
- Passkeys require user verification (biometric or PIN). Each sign-in challenge works once and expires after 5 minutes.
- Accounts live in `morcoin-accounts.db`, separate from the ledger. **Back it up.** The ledger can be rebuilt from the blockchain; accounts can't.

**Putting it online:** passkeys only work over HTTPS (or `localhost`). Serve the dashboard behind HTTPS and pass its public address:

```bash
npm run tracker -- dashboard --origin https://dash.morcoin.com --host 127.0.0.1 --port 4000
```

Then point an HTTPS reverse proxy (Caddy, nginx, a cloud load balancer) at port 4000. Passkeys are tied to that domain, so pick it before inviting people.

## Setup

Requires Node.js 22.18 or newer.

```bash
cd tracker
npm install
cp config/wallets.example.json config/wallets.json
```

Edit `config/wallets.json`:

| Field | Meaning |
|---|---|
| `network` | `base-sepolia` (test network) or `base` (real money) |
| `startBlock` | Block to start from, e.g. the block where the wallet was created or first funded. Earlier history is captured as an opening balance. |
| `confirmations` | Blocks to wait before a transfer counts as final (default 10) |
| `wallets` | Wallets Morcoin controls (treasury, payroll, …) |
| `contacts` | Known outside parties: employees, vendors, customers, exchanges |

`config/wallets.json` and the database are git-ignored, so the address book stays off GitHub.

To use a private RPC provider (Alchemy, QuickNode, Coinbase Developer Platform), set `MORCOIN_RPC_URL`. The free public endpoints are rate-limited, and may not answer the historical balance queries used for opening balances and reconciliation.

## Commands

```bash
npm run tracker -- watch        # follow the chain live
npm run tracker -- sync         # catch up once and exit
npm run tracker -- list         # recent transfers
npm run tracker -- export --out november.csv
npm run tracker -- balances     # ledger vs on-chain balance per wallet
npm run tracker -- dashboard    # live web dashboard at http://localhost:4000
```

Example `watch` output:

```
2026-11-29T15:02:11.000Z  IN      10000 USDC  Acme Corp -> Treasury  0x8f3a91c2…
2026-11-29T15:04:37.000Z  INT      6000 USDC  Treasury -> Payroll  0x1b77e0d4…
2026-11-29T15:05:02.000Z  OUT      4000 USDC  Payroll -> Jane Doe  0xc2a0f9e1…
2026-11-29T15:09:48.000Z  IN          0 USDC  UNKNOWN -> Payroll  0x77de0a13…  !! unknown_counterparty lookalike_of:Jane Doe zero_value
```

## How the ledger stays correct

- The database stores only facts read from the chain. Names and categories come from the address book when you list or export, so adding a contact relabels past transfers too.
- Each scanned block range is saved in one database transaction: its transfers and the new checkpoint are saved together or not at all.
- A ledger is tied to one network, token, start block and wallet set. If the config changes any of these, the tracker refuses to run rather than produce incomplete books. Delete the `.db` file to rebuild it from the chain.

## Tests

```bash
npm test          # runs against a simulated chain, no network needed
npm run typecheck

# Real passkey sign-in in Chromium with a simulated authenticator (needs Playwright installed):
npm run tracker -- dashboard --demo --port 4123 > demo.log &
node test/e2e/passkeys.e2e.cjs demo.log
```

## Not yet included

- **Live USD prices.** Amounts are recorded in exact USDC. A depeg check (recording the USDC/USD price at each transfer) and the USD value of gas fees are next.
- **Multisig gas fees.** With a Safe multisig, gas is paid by whichever signer executes the transaction. Add signer addresses as wallets, or a future "fee payers" list, to record those fees.
- **Alerts** beyond the terminal (email or Slack).
- **Hosting** the dashboard on a domain with HTTPS, and inviting people from the dashboard instead of the command line.
- **Hours approvals.** The dashboard shows wages once paid. Linking each payment to the approved shift it pays for comes with the approvals system.
- **Exchange accounts** (Coinbase and others), whose internal movements don't appear on-chain.
