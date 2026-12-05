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

**Workers sign themselves up.** Each business has a join link like `https://dash.morcoin.com/join/BEAN-7K2Q`, shown on the manager's **Team and hours** page. A worker opens it and:

1. Enters their name and email. Morcoin emails a 6-digit code (15 minutes, 5 tries, 5 codes an hour per email).
2. Enters the code, which proves the email is theirs.
3. Creates a passkey (Face ID, fingerprint or device PIN). No password.

If the business already has that email (added on the Team page, or sent with their hours), the worker is matched to their pay right away. Anyone else waits until a manager taps **Confirm** (or "Doesn't work here", which closes the account). Until confirmed, a worker sees nothing but a waiting message. Managers can make a new join code at any time; the old link stops working.

**Then they add their wallet.** The dashboard asks for the Base address that should receive their pay:
- Saving it needs a fresh passkey check, not just being signed in.
- Typos in checksummed addresses are caught. The zero address, business payout wallets and wallets already used by another account are refused.
- Changing a wallet later takes effect after **48 hours**. Until then, pay keeps going to the old wallet, early cash-outs pause, and the worker is emailed and can cancel. So someone who gets into an account can't quickly redirect pay.
- Workers can't cash out early until they're confirmed and have a wallet.

**Email:** the demo prints codes in the terminal. Before real users, connect an email provider (Postmark, Amazon SES, Resend…) in `src/mailer.ts`.

**Setting people up** (Morcoin staff, on the server):

```bash
# First Morcoin admin
npm run tracker -- accounts add-person --role admin --email you@morcoin.com --name "Your Name"

# Onboard a business: its payout wallet must also be listed under "wallets" in config/wallets.json
npm run tracker -- accounts add-business --name "Bean There Coffee" --wallet 0x…
npm run tracker -- accounts add-person --role manager --business "Bean There Coffee" --email rosa@… --name "Rosa Diaz"
npm run tracker -- accounts add-person --role worker  --business "Bean There Coffee" --email maya@… --name "Maya Johnson"   # optional: workers can sign up themselves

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

## Approved hours in (earnings intake)

Before anyone is paid, the business tells Morcoin what each worker earned. Each approved shift becomes an **earning** the worker can see: available now, requested, sending or paid. Businesses send hours whichever way suits them, and all three ways go through the same checks.

| Way in | For | Status |
|---|---|---|
| **Spreadsheet upload** (`.csv`, `.xlsx`) | Anyone: timesheets, payroll exports, hand-made sheets | Ready |
| **Earnings API** (`POST /api/v1/earnings`) | Payroll tools, Zapier/Make, a business's own code | Ready |
| **Square** (`POST /api/v1/connectors/square`) | Square timecards (Labor API), by search result or webhook | Ready. Field names are from Square's docs; verify against a Square sandbox before using real pay |
| Gusto, QuickBooks Time/Payroll, ADP, Paychex, Toast, 7shifts, Homebase, When I Work, Deputy | | Planned. Each needs a developer or partner account. Until then, use the API through Zapier/Make, or upload their export |

![Import check](docs/import-check.png)

**What the spreadsheet check does.** Managers upload a file on the **Team and hours** page. Morcoin finds the header row (even below title rows), works out which column is which, and checks every row:

- Clock in/out minus breaks agrees with the hours. Overnight shifts are handled.
- Hours × rate (+ overtime + tips) agrees with gross pay, to the cent.
- Gross − deductions agrees with take-home pay, and take-home pay isn't more than gross.
- The worker belongs to this business (matched by linked ID, then email, then exact unique name; never guessed).
- Dates are real (a month 13 is refused, not swapped), there are no duplicate rows, and no shift is over the $2,000 safety limit.
- A "Total" row agrees with the rows above it.

The manager sees each problem in plain English, can fix the column choices, and approves only the clean rows. If a sheet has no take-home pay column, they must confirm that gross amounts are what workers should get. Tax and wage math stay with the business; Morcoin only checks that the sheet agrees with itself.

**Never paid twice.** Each shift has a stable key: the system's shift ID, or for spreadsheets a fingerprint of worker, date and clock-in. Sending the same shift again changes nothing. A corrected shift updates the earning (logged with before/after) while it's still unrequested. Once a worker requests or is paid for it, it's locked, and later changes are reported as conflicts.

All money math is exact integer arithmetic in millionths of a dollar (USDC's own precision), rounded half-up to the cent. No floating point.

**API example** (a key belongs to one business; create it on the Import page or with `earnings api-key`):

```bash
curl -X POST https://dash.morcoin.com/api/v1/earnings \
  -H "Authorization: Bearer mk_…" -H "Content-Type: application/json" \
  -d '{"shifts":[{"id":"shift-123","worker":{"email":"maya@example.com"},"date":"2026-12-04","hours":"7.5","amount":"153.00"}]}'
```

Amounts are decimal strings. Each shift in the response comes back as `added`, `updated`, `unchanged`, `cancelled` (send `"cancelled": true`), `rejected` (with the reason) or `conflict`. Keys are stored only as hashes.

**Command line** (Morcoin staff):

```bash
npm run tracker -- earnings import --business "Bean There Coffee" --file examples/timesheet-with-mistakes.csv   # check only
npm run tracker -- earnings import --business "Bean There Coffee" --file week.xlsx --commit                      # approve clean rows
npm run tracker -- earnings list --business "Bean There Coffee"
npm run tracker -- earnings api-key --business "Bean There Coffee" --name "Gusto via Zapier"
npm run tracker -- earnings link --business "Bean There Coffee" --source square --external-id TM_123 --email maya@example.com
npm run tracker -- earnings connectors
```

`examples/` has a clean timesheet and one with typical mistakes to try.

## Paychecks: pulling early and what's left

Taxes are withheld per **paycheck**, on the whole pay period's gross, by the business's payroll. A single shift has no final tax amount. So when a worker pulls money before payday, Morcoin treats it as an **advance against that paycheck**, and settles the paycheck once payroll confirms its real numbers:

```
left on payday = confirmed take-home pay − everything pulled early
```

**Each day's pay after taxes and deductions.** The business already pays each worker on a regular schedule, so it knows their taxes and deductions. Morcoin records them once per worker from a recent paycheck, which must add up to the cent:

- **Taxes** as a share of gross (rounded up).
- **Each deduction**, either a flat amount per paycheck (health insurance, a garnishment) or a percent of gross (401(k)). Itemized deductions must add up to the paycheck's deductions total.
- The worker's **usual paycheck gross**.
- Their **overall take-home share** (net ÷ gross), as a cross-check.

```
Maya's last paycheck: $1,600 gross − $286 taxes − $50 health insurance = $1,264
One 8-hour day at $20/h = $160 gross
  − $28.61 taxes (17.88%, rounded up)
  − $50.00 health insurance (the whole paycheck's deduction, taken out on day one)
  = $81.39  →  she can cash out $73.25 today
Ten days: $1,263.92 estimated (8 cents under the real $1,264); $1,137.52 cashable; $126.48 on payday
```

**Always on the underpaying side.** When there's any doubt, the estimate goes low, and the difference arrives on payday:
- Taxes and percent deductions round up; take-home rounds down.
- Per-paycheck deductions come out in full, as soon as the period starts.
- Pay above the usual paycheck (overtime, extra shifts) is assumed taxed at least 40%, in case it lands in a higher bracket.
- The estimate is the **lower** of the itemized math and the overall take-home share.
- Rates only go up automatically. The tax share is the highest of the business's figure and the last three confirmed paychecks. If payroll takes out a deduction that isn't on file, it's added to future estimates ("Other deductions seen on recent paychecks") and flagged.
- When payroll confirms, anything higher than expected (taxes, deductions, or take-home below the estimate) is flagged.

Deductions can change at any time, and the cash-out limit adjusts immediately:

```bash
npm run tracker -- payroll rate --email maya@example.com --gross 1600 --taxes 286 --net 1184 \
                                --item "Health insurance=50.00" --item "401(k)=5%"
npm run tracker -- payroll deductions --email maya@example.com \
                                --item "Health insurance=50.00" --item "401(k)=5%" --item "Wage garnishment=200.00"
# By API:
#   POST /api/v1/worker-rates {"workers":[{"worker":{"email":"…"},"gross":"1600.00","taxes":"286.00","net":"1184.00",
#                              "deductions":[{"name":"Health insurance","amount":"50.00"},{"name":"401(k)","percent":"5"}]}]}
#   POST /api/v1/deductions   {"workers":[{"worker":{"email":"…"},"deductions":[...]}]}
```

**Before payroll confirms**, workers can cash out up to **90% of that estimated take-home pay** (adjustable per business). The rest arrives at once on payday, along with whatever the estimate held back. Workers with nothing on file yet are estimated at 30% taken out until the business sends their numbers or their first paycheck is confirmed.

Every amount a worker can receive is rounded **down** to the cent.

**When payroll confirms** (on the API, the command line, or later the dashboard), the paycheck must add up exactly: gross − taxes − deductions = take-home, to the cent, or it's refused with the difference. Then:
- What's left is scheduled to send on payday.
- The pay period closes: its shifts can't be changed or added to.
- Payroll gross that differs from the approved shifts is flagged (PTO, a bonus, a missing shift).
- Sending the same paycheck again changes nothing. Different numbers for a confirmed paycheck are refused and need support.
- If early pulls ever exceed the real take-home pay (say, an unexpected garnishment), the shortfall is recorded and shown. Nothing is taken from future pay automatically.
- After payday, a worker can't pull from that period until payroll confirms it.
- A pull that fails on-chain is given back to that period, even after it was settled.

Pulls are checked and recorded in one database transaction, so two requests at once can't spend the same pay. Each pull is taken from the oldest open pay period first. Every setting change, pull and confirmation is logged.

```bash
npm run tracker -- payroll schedule --business "Bean There Coffee" --frequency biweekly --anchor 2026-11-29 --payday-lag 5 --access 90 --withholding 30
npm run tracker -- payroll worker  --email luis@example.com --withholding 0          # contractor
npm run tracker -- payroll show    --email maya@example.com
npm run tracker -- payroll confirm --business "Bean There Coffee" --email maya@example.com --date 2026-12-12 \
                                   --gross 418.00 --taxes 63.18 --deductions 25.00 --net 329.82
npm run tracker -- payroll due
```

Payroll systems can confirm many paychecks at once:

```bash
curl -X POST https://dash.morcoin.com/api/v1/paychecks -H "Authorization: Bearer mk_…" -H "Content-Type: application/json" \
  -d '{"paychecks":[{"worker":{"email":"maya@example.com"},"periodEnd":"2026-12-12","gross":"418.00","taxes":"63.18","deductions":"25.00","net":"329.82"}]}'
```

**What Morcoin does not calculate:** the tax itself (federal and state income tax, Social Security, Medicare, local taxes, W-4s, filings). That stays with the business's payroll provider, which is licensed and liable for it. Morcoin's job is to make sure the money already pulled plus the money sent on payday equals the paycheck payroll confirmed, exactly.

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
- **Worker earnings view and payouts.** Workers can't see or request their approved earnings in the dashboard yet, and nothing is paid from them. That's the next step.
- **Live connections** to Gusto, QuickBooks, ADP and the others listed above.
- **Exchange accounts** (Coinbase and others), whose internal movements don't appear on-chain.
